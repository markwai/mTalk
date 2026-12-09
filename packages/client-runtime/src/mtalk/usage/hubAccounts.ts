import type { HubAccount, HubAccountsCommand, HubAccountsSnapshot } from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

type WithoutSource<T> = T extends unknown ? Omit<T, "sourceId" | "hubRevision"> : never;
export type HubAccountAction = WithoutSource<HubAccountsCommand>;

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
