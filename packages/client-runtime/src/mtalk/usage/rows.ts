import { mFallback, msg, type M } from "gt-i18n";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { selectUsageHost, STALE_READING_MS } from "@t3tools/shared/mtalk/usage/host";
import {
  ProviderDriverKind,
  type EnvironmentId,
  type UsageCardSettings,
  type UsageAccountOrder,
  type UsageLimitSourceId,
  type UsageHubAccountState,
  type ServerProviderUsageLimits,
  type ServerProviderUsageWindow,
} from "@t3tools/contracts";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  type LimitPoolWindow,
  type LimitPace,
  hubAccountReadingKey,
  hubAccountName,
  isPastReset,
  limitAccountKeyResolver,
  type LimitAccount,
} from "@t3tools/shared/usageLimits";

type Presentations = Parameters<typeof collectLimitAccounts>[0];
export interface UsageAccountRow {
  readonly hub?:
    | {
        readonly environmentId: EnvironmentId;
        readonly sourceId: UsageLimitSourceId;
        readonly label: string;
        readonly mac: string;
      }
    | undefined;
  readonly holders?: readonly { readonly environmentId: EnvironmentId; readonly label: string }[];
  readonly reachability?:
    | { readonly lastReachedAt: string | null; readonly unreachableSince: string | null }
    | undefined;
  readonly key: string;
  readonly account: LimitAccount | undefined;
  readonly state: UsageHubAccountState | undefined;
  readonly checkedAt: string;
  /** The Mac whose reading is shown, when one is known. */
  readonly readBy?: { readonly environmentId: EnvironmentId; readonly label: string } | undefined;
  /** When that Mac last polled its hub; a hub keeps its own older reading time per account. */
  readonly polledAt?: string | undefined;
  readonly sourceLabel: string;
  readonly name: string;
  readonly secondaryLabel?: string | undefined;
  readonly driver: string;
}

/** Detailed display rows never enter the shared readings or pooled totals. */
export function collectUsageAccountRows(
  input: Presentations,
  order: UsageAccountOrder = [],
  now?: number,
  includeOtherSources = false,
): readonly UsageAccountRow[] {
  const presentations = selectUsageHost(input).presentations;
  const readings = collectLimitAccounts(presentations);
  const rows = new Map<string, UsageAccountRow>();
  const hubs = new Map<string, Map<string, NonNullable<UsageAccountRow["hub"]>>>();
  const resolveKey = limitAccountKeyResolver(presentations);
  // The merge keeps the freshest reading but lists every Mac that reported the account.
  const nativeReader = (account: LimitAccount) =>
    account.environments.find(({ environmentId }) =>
      presentations
        .get(environmentId)
        ?.serverConfig?.providers.some(
          (provider) =>
            provider.usageLimits?.checkedAt === account.limits.checkedAt &&
            provider.driver === account.driver &&
            provider.auth.email?.trim().toLowerCase() === account.email?.trim().toLowerCase() &&
            provider.auth.workspaceId === account.workspaceId,
        ),
    );
  const readingKey = (account: LimitAccount) =>
    account.driver === "antigravity"
      ? account.key
      : (resolveKey({ ...account, usageLimits: account.limits }) ?? account.key);
  const hubReader = (account: LimitAccount) => {
    for (const [environmentId, presentation] of presentations) {
      for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
        if (
          source.accounts.some(
            (candidate) =>
              (resolveKey(candidate) ?? hubAccountReadingKey(environmentId, source, candidate)) ===
                readingKey(account) && candidate.usageLimits.checkedAt === account.limits.checkedAt,
          )
        )
          return {
            readBy: { environmentId, label: presentation.entry.target.label },
            polledAt: source.checkedAt,
          };
      }
    }
    return undefined;
  };
  for (const [environmentId, presentation] of presentations) {
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.kind === "cliproxy") {
        for (const identity of [
          ...source.accounts,
          ...(source.hubAccountStates ?? []).map((state) => ({
            ...state,
            driver: ProviderDriverKind.make(state.driver),
          })),
        ]) {
          const key = resolveKey(identity) ?? hubAccountReadingKey(environmentId, source, identity);
          const origins = hubs.get(key) ?? new Map();
          origins.set(`${environmentId}:${source.id}`, {
            environmentId,
            sourceId: source.id,
            label: source.label,
            mac: presentation.entry.target.label,
          });
          hubs.set(key, origins);
        }
      }
      for (const state of source.hubAccountStates ?? []) {
        const listed = source.accounts.find((account) => account.id === state.id) ?? state;
        const identity = {
          ...listed,
          ...state,
          driver: ProviderDriverKind.make(state.driver),
          email: state.email ?? listed.email,
          workspaceId: state.workspaceId ?? listed.workspaceId,
        };
        const key = resolveKey(identity) ?? hubAccountReadingKey(environmentId, source, identity);
        const account = readings.find((reading) => readingKey(reading) === key);
        const previous = rows.get(key);
        if (previous && previous.checkedAt > source.checkedAt) continue;
        rows.set(key, {
          key,
          account,
          state,
          driver: state.driver,
          checkedAt: source.checkedAt,
          ...(account && nativeReader(account)
            ? { readBy: nativeReader(account) }
            : ((account ? hubReader(account) : undefined) ?? {
                readBy: { environmentId, label: presentation.entry.target.label },
                polledAt: source.checkedAt,
              })),
          sourceLabel: `${presentation.entry.target.label} · ${source.label}`,
          name: state.email ?? hubAccountName(state),
        });
      }
    }
  }
  for (const account of readings) {
    if (!includeOtherSources && !isUsageCardDriver(account.driver)) continue;
    const key = readingKey(account);
    if (rows.has(key)) continue;
    const mac = account.environments.map((entry) => entry.label).join(", ");
    const native = nativeReader(account);
    const hubReading = native ? undefined : hubReader(account);
    rows.set(key, {
      key,
      account,
      state: undefined,
      driver: account.driver,
      name:
        account.driver === "antigravity"
          ? mac || account.sourceLabel || "Gemini"
          : (account.email ?? account.displayName ?? account.driver),
      sourceLabel: account.sourceLabel ?? mac,
      checkedAt: account.limits.checkedAt,
      readBy:
        native ??
        hubReading?.readBy ??
        (account.environments.length === 1 ? account.environments[0] : undefined),
      polledAt: hubReading?.polledAt,
    });
  }
  if (includeOtherSources) {
    for (const source of collectHttpQuotaSources(presentations)) {
      for (const quota of source.quotaAccounts ?? []) {
        const key = JSON.stringify(["http", source.key, quota.id]);
        const driver = "http";
        const account: LimitAccount = {
          key,
          driver: ProviderDriverKind.make(driver),
          displayName: quota.label,
          email: undefined,
          plan: undefined,
          accentColor: undefined,
          environments: [],
          sourceLabel: source.label,
          redeem: null,
          limits: { checkedAt: source.checkedAt, windows: quota.windows },
        };
        rows.set(key, {
          key,
          account,
          driver,
          name: quota.label,
          secondaryLabel: source.label,
          state: undefined,
          sourceLabel: source.label,
          checkedAt: source.checkedAt,
        });
      }
    }
  }
  const allRows = [...rows.values()];
  const emailOf = (row: UsageAccountRow) =>
    (row.state?.email ?? row.account?.email)?.trim().toLowerCase();
  return sortUsageAccountRows(
    allRows.map((row) => {
      const email = emailOf(row);
      const duplicateEmail =
        email &&
        allRows.some(
          (other) => other !== row && other.driver === row.driver && emailOf(other) === email,
        );
      const workspaceId = row.state?.workspaceId?.trim() || row.account?.workspaceId?.trim();
      const secondaryLabel = !duplicateEmail
        ? undefined
        : workspaceId
          ? workspaceId.slice(0, 8)
          : row.state && email
            ? hubAccountName(row.state)
                .replace(new RegExp(email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "")
                .replace(/^(?:claude|codex)[-_.\s]*/i, "")
                .replace(/^[-_.\s]+|[-_.\s]+$/g, "")
                .replace(/[-_.\s]{2,}/g, "-") || undefined
            : undefined;
      const origins = hubs.get(row.key);
      const onlyHub = origins?.size === 1 ? [...origins.values()][0] : undefined;
      const hub =
        onlyHub && presentations.get(onlyHub.environmentId)?.connection?.phase !== "disconnected"
          ? onlyHub
          : undefined;
      const holders = [
        ...new Map([
          ...(origins
            ? [...origins.values()].map(
                (origin) =>
                  [
                    origin.environmentId,
                    { environmentId: origin.environmentId, label: origin.mac },
                  ] as const,
              )
            : []),
          ...(row.account?.environments ?? []).map(
            (entry) => [entry.environmentId, entry] as const,
          ),
        ]).values(),
      ];
      const reachability = row.readBy
        ? presentations.get(row.readBy.environmentId)?.serverConfig?.mtalkUsageReachability
        : undefined;
      return {
        ...row,
        secondaryLabel: secondaryLabel ?? row.secondaryLabel,
        hub,
        holders,
        reachability,
      };
    }),
    order,
    now ?? Math.max(0, ...allRows.map((row) => Date.parse(row.checkedAt))),
  );
}

/** First matching saved rank wins, even when that account cannot serve. */
export function sortUsageAccountRows(
  rows: readonly UsageAccountRow[],
  order: UsageAccountOrder,
  now: number,
): readonly UsageAccountRow[] {
  const providers = new Map([
    ["claudeAgent", 0],
    ["codex", 1],
    ["antigravity", 2],
  ]);
  const ranked = rows.map((row) => {
    const index = order.findIndex(
      (entry) =>
        entry.provider === row.driver && entry.match === "exact" && entry.value === row.key,
    );
    const quotas = usageRowLimits(row, now).windows.filter(
      (window) => !(window.kind === "monthly" && window.windowDurationMins === undefined),
    );
    const general = quotas.filter((window) => !window.label.includes(" · "));
    const blocking = general.length > 0 ? general : quotas;
    const problem =
      usageRowStatus(row) !== null ||
      quotas.length === 0 ||
      blocking.some((window) => window.usedPercent >= 100) ||
      (row.state?.cooldownUntil !== undefined && Date.parse(row.state.cooldownUntil) > now);
    const resets = quotas.flatMap((window) => {
      const at = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
      return at > now ? [at] : [];
    });
    return {
      row,
      rank: index < 0 ? order.length : index,
      problem,
      reset: resets.length > 0 ? Math.min(...resets) : Number.POSITIVE_INFINITY,
    };
  });
  return ranked
    .sort(
      (a, b) =>
        (providers.get(a.row.driver) ?? 3) - (providers.get(b.row.driver) ?? 3) ||
        a.row.driver.localeCompare(b.row.driver) ||
        a.rank - b.rank ||
        Number(a.problem) - Number(b.problem) ||
        a.reset - b.reset ||
        (b.row.state?.priority ?? 0) - (a.row.state?.priority ?? 0) ||
        a.row.name.localeCompare(b.row.name) ||
        a.row.key.localeCompare(b.row.key),
    )
    .map(({ row }) => row);
}

/** Visible accounts swap among their own saved slots, so unseen accounts and patterns keep their place. */
export function replaceUsageAccountOrder(
  order: UsageAccountOrder,
  provider: UsageAccountRow["driver"],
  rows: readonly UsageAccountRow[],
  rankedCount = rows.length,
): UsageAccountOrder {
  const visible = new Set(rows.map((row) => row.key));
  const ranked = rows
    .slice(0, rankedCount)
    .map((row) => ({ provider, match: "exact" as const, value: row.key }));
  let filled = 0;
  let afterLastSlot = -1;
  const kept: UsageAccountOrder[number][] = [];
  for (const entry of order) {
    if (entry.provider !== provider || entry.match !== "exact" || !visible.has(entry.value)) {
      kept.push(entry);
      continue;
    }
    const slot = ranked[filled];
    filled += 1;
    if (!slot) continue;
    kept.push(slot);
    afterLastSlot = kept.length;
  }
  // Newly ranked rows follow the last visible slot, so they never jump past unseen accounts.
  kept.splice(afterLastSlot < 0 ? kept.length : afterLastSlot, 0, ...ranked.slice(filled));
  return kept;
}

export function moveUsageAccountOrder(
  order: UsageAccountOrder,
  rows: readonly UsageAccountRow[],
  from: number,
  to: number,
): UsageAccountOrder {
  const row = rows[from];
  if (!row || to < 0 || to >= rows.length || from === to) return order;
  const rankedCount = rows.filter((row) =>
    order.some(
      (entry) =>
        entry.provider === row.driver && entry.match === "exact" && entry.value === row.key,
    ),
  ).length;
  const next = [...rows];
  next.splice(from, 1);
  next.splice(to, 0, row);
  // A row entering the ranked block grows it; otherwise the last ranked row would fall out.
  const ranked = Math.max(to + 1, rankedCount + (from < rankedCount ? 0 : 1));
  return replaceUsageAccountOrder(order, row.driver, next, ranked);
}

export function usageRowLimits(row: UsageAccountRow, now: number): ServerProviderUsageLimits {
  if (row.state?.disabled) return { checkedAt: row.checkedAt, windows: [] };
  const read = row.account?.limits ?? {
    checkedAt: row.state?.observedAt ?? row.checkedAt,
    windows: row.state?.observedAt ? (row.state.windows ?? []) : [],
  };
  // A limit past its reset has refilled even though nobody has read it since; estimate it empty.
  const limits = {
    ...read,
    windows: read.windows.map((window) =>
      isPastReset(window, now) ? { ...window, usedPercent: 0 } : window,
    ),
  };
  const account: LimitAccount = row.account
    ? { ...row.account, limits }
    : {
        key: row.key,
        driver: ProviderDriverKind.make(row.driver),
        displayName: row.name,
        email: row.state?.email,
        plan: row.state?.plan,
        accentColor: undefined,
        environments: [],
        sourceLabel: row.sourceLabel,
        redeem: null,
        limits,
      };
  const adjusted =
    collectLimitPools([account], now)[0]?.windows.flatMap((window) => window.members) ?? [];
  return {
    ...limits,
    windows: limits.windows.map(
      (reported) =>
        adjusted.find(({ window }) => window.id === reported.id && window.kind === reported.kind)
          ?.window ?? reported,
    ),
  };
}

export function formatUsageNumber(value: string | number, locale: string): string {
  const number = Number(value);
  return Number.isFinite(number)
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(number)
    : String(value);
}

export function usageRowStatus(row: UsageAccountRow) {
  const state = row.state;
  if (state?.disabled) return "off";
  if (state?.status === "error" || state?.errorText) return "error";
  if (state?.unavailable) return "unavailable";
  return state?.status && !["active", "ready", "ok"].includes(state.status.toLowerCase())
    ? "attention"
    : null;
}

export function isUsageCardDriver(
  driver: string,
): driver is "claudeAgent" | "codex" | "antigravity" {
  return driver === "claudeAgent" || driver === "codex" || driver === "antigravity";
}

export function usageCardGroups(rows: readonly UsageAccountRow[], card?: UsageCardSettings) {
  if (card && !card.showAccounts) return [];
  const groups = new Map<string, UsageAccountRow[]>();
  for (const row of rows) {
    if (
      usageRowStatus(row) === "off" ||
      card?.hiddenProviders.includes(row.driver) ||
      card?.hiddenAccounts.includes(row.key)
    )
      continue;
    const group = groups.get(row.driver) ?? [];
    group.push(row);
    groups.set(row.driver, group);
  }
  const rank = (pins: readonly string[] | undefined, key: string) => {
    const index = pins?.indexOf(key) ?? -1;
    return index === -1 ? Infinity : index;
  };
  return [...groups]
    .map(([driver, accounts]) => ({
      driver,
      accounts: accounts.sort(
        (a, b) => rank(card?.pinnedAccounts, a.key) - rank(card?.pinnedAccounts, b.key),
      ),
    }))
    .sort((a, b) => rank(card?.pinnedProviders, a.driver) - rank(card?.pinnedProviders, b.driver));
}

export function toggleCardItem(ids: readonly string[], key: string) {
  return ids.includes(key) ? ids.filter((id) => id !== key) : [...ids, key];
}

export function collectUsageAccountGroups(
  presentations: Presentations,
  now: number,
  order: UsageAccountOrder = [],
) {
  const rows = collectUsageAccountRows(presentations, order, now);
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  return (["claudeAgent", "codex", "antigravity"] as const).flatMap((driver) => {
    const accounts = rows.filter((row) => row.driver === driver);
    if (accounts.length === 0) return [];
    const pool = pools.find((pool) => pool.driver === driver);
    return [
      { driver, rows: accounts, totals: pool && pool.accounts.length > 1 ? pool.windows : [] },
    ];
  });
}

export function usagePaceLabel(pace: LimitPace, resolve: M = mFallback) {
  const labels = { ahead: msg("ahead of pace"), on: msg("on pace"), under: msg("under pace") };
  return resolve(labels[pace]);
}

export function usagePoolSummary(window: LimitPoolWindow, now: number, resolve: M = mFallback) {
  const parts = [
    resolve(msg`${{ label: window.label }}: ${{ remaining: window.remainingPercent }}% left`),
  ];
  if (window.pace) parts.push(usagePaceLabel(window.pace, resolve));
  const refill = window.resets.find((reset) => reset.at > now && reset.restoresPercent > 0);
  if (refill)
    parts.push(
      resolve(
        msg`+${{ percent: refill.restoresPercent }}% in ${{ duration: formatDuration(refill.at - now, resolve) }}`,
      ),
    );
  return parts.join(" · ");
}

/** `shown` is whether the card displays the status line; raw text joins Full error only then. */
export function usageRowMessage(state: UsageHubAccountState | undefined, shown = true) {
  const raw = state?.statusMessage;
  let message = raw;
  if (raw) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed !== null && typeof parsed === "object") {
        const error = "error" in parsed ? parsed.error : undefined;
        const nested =
          error !== null && typeof error === "object" && "message" in error
            ? error.message
            : undefined;
        const top = "message" in parsed ? parsed.message : undefined;
        message =
          typeof nested === "string" && nested.trim()
            ? nested.trim()
            : typeof top === "string" && top.trim()
              ? top.trim()
              : raw;
      }
    } catch {
      // Hubs also send plain text and incomplete JSON; display those unchanged.
    }
  }
  const fullError =
    shown && message !== raw
      ? [...new Set([raw, state?.errorText].filter((text) => text))].join("\n\n")
      : state?.errorText;
  return { message, fullError };
}

/** How a row's limits are shown: past-reset limits lose their countdown and pace. */
export function usageRowDisplayWindow(window: ServerProviderUsageWindow, now: number) {
  return isPastReset(window, now)
    ? { ...window, resetsAt: undefined, windowDurationMins: undefined }
    : window;
}

/** Limits shown as refilled because their reset passed after the last reading. */
export function usageRowResetNote(
  limits: ServerProviderUsageLimits,
  now: number,
  formatTime: (iso: string) => string,
  resolve: M = mFallback,
): string | null {
  const notes = limits.windows.flatMap((window) =>
    window.resetsAt && isPastReset(window, now)
      ? [
          resolve(
            msg`${{ label: window.label }} reset at ${{ time: formatTime(window.resetsAt) }}, not read since`,
          ),
        ]
      : [],
  );
  return notes.length > 0 ? notes.join(" · ") : null;
}

/** Why a row's reading is old, or null while it is fresh. */
export function usageRowStaleNote(
  row: UsageAccountRow,
  checkedAt: string,
  presentations: Presentations,
  now: number,
  formatTime: (iso: string) => string,
  resolve: M = mFallback,
): string | null {
  const old = now - Date.parse(checkedAt) > STALE_READING_MS;
  if (!old && !row.reachability?.unreachableSince) return null;
  const time = formatTime(checkedAt);
  if (!row.readBy) return resolve(msg`As of ${{ time }}`);
  const mac = row.readBy.label;
  if (row.reachability?.unreachableSince) {
    const since = formatTime(row.reachability.unreachableSince);
    return resolve(msg`As of ${{ time }} · ${{ mac }} unreachable since ${{ since }}`);
  }
  if (
    row.reachability?.lastReachedAt &&
    now - Date.parse(row.reachability.lastReachedAt) < STALE_READING_MS
  )
    return resolve(msg`As of ${{ time }}`);
  const connection = presentations.get(row.readBy.environmentId)?.connection;
  if (connection && connection.phase !== "connected")
    return resolve(msg`As of ${{ time }} · ${{ mac }} is not connected`);
  // Only a hub poll time shows the Mac stopped; an old reading alone can be a failed read.
  return row.polledAt && now - Date.parse(row.polledAt) > STALE_READING_MS
    ? resolve(msg`As of ${{ time }} · ${{ mac }} paused checking (locked, on battery or idle)`)
    : resolve(msg`As of ${{ time }}`);
}
