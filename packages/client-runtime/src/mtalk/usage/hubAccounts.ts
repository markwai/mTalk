import type {
  HubAccount,
  HubAccountsCommand,
  HubAccountsSnapshot,
  ServerProvider,
  UnifiedSettings,
  UsageLimitSourceId,
  UsageLimitSourceSnapshot,
  UsageLimitSourceSnapshots,
} from "@t3tools/contracts";
import { normalizedUsageHubUrl, usageHubOriginsMatch } from "@t3tools/shared/mtalk/usage/sources";
import { parseUrl } from "@t3tools/shared/url";
import { mFallback, msg, part, plural, type M } from "gt-i18n";

type WithoutSource<T> = T extends unknown ? Omit<T, "sourceId" | "hubRevision"> : never;
export type HubAccountAction = WithoutSource<HubAccountsCommand>;

export type HubAccountProvider = "claude" | "codex";

export function hubProviderForDriver(driver: ServerProvider["driver"]): HubAccountProvider | null {
  if (driver === "claudeAgent") return "claude";
  if (driver === "codex") return "codex";
  return null;
}

function accountRows(snapshot: UsageLimitSourceSnapshot, driver: ServerProvider["driver"]) {
  const states = snapshot.hubAccountStates?.filter((account) => account.driver === driver);
  const accounts = states?.length
    ? states
    : snapshot.accounts.filter((account) => account.driver === driver);
  const emails = new Set<string>();
  const duplicates = new Set<string>();
  for (const account of accounts) {
    const email = account.email?.trim();
    if (!email) continue;
    if (emails.has(email)) duplicates.add(email);
    emails.add(email);
  }
  return accounts.map((account) => {
    const email = account.email?.trim();
    const tag =
      account.workspaceId?.slice(0, 8) ??
      (email && duplicates.has(email)
        ? (/^claude-([0-9a-f]{8})-/.exec(account.id)?.[1] ?? account.id)
        : undefined);
    return {
      id: account.id,
      identity: [email || account.id, tag].filter(Boolean).join(" · "),
      plan: account.plan,
      disabled: "disabled" in account && account.disabled,
    };
  });
}

export function configuredHubSources(
  configuredSources: UnifiedSettings["usageLimitSources"],
  endpoint?: string,
) {
  const matches = Object.entries(configuredSources).flatMap(([id, config]) => {
    if (
      config.kind !== "cliproxy" ||
      !config.enabled ||
      (endpoint && !usageHubOriginsMatch(endpoint, config.url))
    )
      return [];
    return [
      {
        id: id as UsageLimitSourceId,
        label: config.label?.trim() || parseUrl(config.url)?.host || id,
        path: parseUrl(normalizedUsageHubUrl(config.url))?.pathname ?? id,
        url: config.url,
      },
    ];
  });
  return matches.map((source) => {
    const same = matches.filter((other) => other.label === source.label);
    if (same.length === 1) return source;
    const ambiguous = same.some((other) => other.id !== source.id && other.path === source.path);
    return { ...source, label: `${source.label} · ${ambiguous ? source.id : source.path}` };
  });
}

/** Drivers report only an origin. Show each saved path there, but reuse readings only from that path. */
export function providerHubSources(
  provider: Pick<ServerProvider, "driver" | "auth">,
  sources: UsageLimitSourceSnapshots,
  configuredSources: UnifiedSettings["usageLimitSources"],
) {
  const endpoint = provider.auth.endpoint;
  if (!endpoint || !hubProviderForDriver(provider.driver)) return [];
  return configuredHubSources(configuredSources, endpoint).map(({ url, ...hub }) => {
    const base = normalizedUsageHubUrl(url);
    const snapshot = sources.find(
      (source) =>
        source.id === hub.id &&
        source.kind === "cliproxy" &&
        source.endpoint !== undefined &&
        normalizedUsageHubUrl(source.endpoint) === base,
    );
    return {
      ...hub,
      error: snapshot?.error,
      accounts: snapshot && !snapshot.error ? accountRows(snapshot, provider.driver) : null,
    };
  });
}

export type ProviderHubSource = ReturnType<typeof providerHubSources>[number];

export function hubAccountSummary(sources: readonly ProviderHubSource[], resolve: M = mFallback) {
  let count = 0;
  let on = 0;
  for (const source of sources) {
    if (!source.accounts) return resolve(msg("Accounts"));
    count += source.accounts.length;
    on += source.accounts.filter((account) => !account.disabled).length;
  }
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} account · ${{ on }} on`,
        other: part`${{ count }} accounts · ${{ on }} on`,
      },
    )}`,
  );
}

export function hubAccountsForProvider(
  snapshot: HubAccountsSnapshot,
  provider?: HubAccountProvider,
  sources?: UnifiedSettings["usageLimitSources"],
): HubAccountsSnapshot {
  if (!provider) return snapshot;
  const hub =
    sources && configuredHubSources(sources).find((entry) => entry.id === snapshot.sourceId);
  return {
    ...snapshot,
    label: hub?.label ?? snapshot.label,
    notice: undefined,
    accounts: snapshot.accounts.filter((account) => account.provider === provider),
    pending: snapshot.pending.filter((session) => session.provider === provider),
    waitingElsewhere: snapshot.waitingElsewhere.filter((session) => session.provider === provider),
  };
}

export function hubAccountSections(
  snapshot: HubAccountsSnapshot | null,
  provider: HubAccountProvider | undefined,
  canInteract: boolean,
) {
  const pending = canInteract ? (snapshot?.pending ?? []) : [];
  return { pending, accounts: provider && pending.length ? [] : (snapshot?.accounts ?? []) };
}

export function hubWaitingProviders(snapshot: HubAccountsSnapshot | null) {
  return new Set(
    [...(snapshot?.pending ?? []), ...(snapshot?.waitingElsewhere ?? [])].map(
      (session) => session.provider,
    ),
  );
}

export function hubCooldownCurrent(account: HubAccount, now: number) {
  return !!account.cooldownUntil && Date.parse(account.cooldownUntil) > now;
}

export function hubAccountName(account: HubAccount) {
  return [account.email ?? account.name, account.tag ?? account.workspaceId?.slice(0, 8)]
    .filter(Boolean)
    .join(" · ");
}

export function hubProviderLabel(provider: string) {
  return provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : provider;
}

export function hubAccountDetails(account: HubAccount) {
  return [hubProviderLabel(account.provider), account.plan].filter(Boolean).join(" · ");
}

export function hubAccountConfirmation(
  snapshot: HubAccountsSnapshot,
  account: HubAccount,
  removing: boolean,
  now: number,
  resolve: M = mFallback,
) {
  const name = hubAccountName(account);
  const hub = snapshot.label;
  const provider = hubProviderLabel(account.provider);
  const last = !snapshot.accounts.some(
    (other) =>
      other.id !== account.id &&
      other.provider === account.provider &&
      !other.disabled &&
      !other.error &&
      !hubCooldownCurrent(other, now),
  );
  const question = removing
    ? resolve(msg`Remove ${{ name }} from ${{ hub }}?`)
    : resolve(msg`Turn off ${{ name }} in ${{ hub }}?`);
  return last
    ? `${question}\n\n${resolve(msg`New ${{ provider }} requests through this hub will fail until another account is added.`)}`
    : question;
}

export function hubCooldownLabel(
  account: HubAccount,
  formatTime: (iso: string) => string,
  now: number,
  resolve: M = mFallback,
) {
  const reset = account.state?.windows
    .filter(
      (window) =>
        window.usedPercent >= 100 && !!window.resetsAt && Date.parse(window.resetsAt) > now,
    )
    .map((window) => window.resetsAt)
    .filter((value): value is string => value !== undefined)
    .sort()
    .at(-1);
  return reset
    ? resolve(msg`Clear anyway: it will cool down again until ${{ reset: formatTime(reset) }}`)
    : resolve(msg("Clear cooldown"));
}

export async function pollHubSignIns(
  snapshot: HubAccountsSnapshot,
  run: (input: HubAccountsCommand) => Promise<void>,
  polling: { current: boolean },
) {
  polling.current = true;
  try {
    for (const session of snapshot.pending)
      await run({
        sourceId: snapshot.sourceId,
        hubRevision: snapshot.hubRevision,
        action: "status",
        sessionId: session.id,
      });
  } finally {
    polling.current = false;
  }
}
