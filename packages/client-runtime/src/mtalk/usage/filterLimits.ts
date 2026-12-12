import { selectUsageHost } from "@t3tools/shared/mtalk/usage/host";
import type { LimitPresentations } from "@t3tools/shared/usageLimits";
import type {
  EnvironmentId,
  ServerProvider,
  UsageProviderKind,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";

export function filterUsageSource(
  source: UsageLimitSourceSnapshot,
  hiddenDrivers: ReadonlySet<string>,
  providers: readonly Pick<ServerProvider, "instanceId" | "driver">[] = [],
): UsageLimitSourceSnapshot | null {
  if (source.kind === "agy" && hiddenDrivers.has("antigravity")) return null;
  const accounts = source.accounts.filter((account) => !hiddenDrivers.has(account.driver));
  const hubAccountStates = source.hubAccountStates?.filter(
    (account) => !hiddenDrivers.has(account.driver),
  );
  const quotaAccounts = source.quotaAccounts?.filter(
    (account) =>
      !providers.some(
        (provider) =>
          provider.instanceId === account.providerInstanceId && hiddenDrivers.has(provider.driver),
      ),
  );
  if (
    accounts.length === 0 &&
    !hubAccountStates?.length &&
    !quotaAccounts?.length &&
    (source.accounts.length || source.hubAccountStates?.length || source.quotaAccounts?.length)
  )
    return null;
  return { ...source, accounts, hubAccountStates, quotaAccounts };
}

export function selectUsageLimits(
  presentations: LimitPresentations,
  selectedEnvironmentIds: ReadonlySet<EnvironmentId> | null,
  hiddenProviders: ReadonlySet<UsageProviderKind>,
) {
  const hiddenDrivers = new Set<string>(
    [...hiddenProviders].map((provider) => (provider === "claude" ? "claudeAgent" : provider)),
  );
  const isVisible = (driver: string) => !hiddenDrivers.has(driver);
  const hostView = selectUsageHost(presentations, selectedEnvironmentIds !== null);
  const selected = new Map(
    [...hostView.presentations].flatMap(([id, presentation]) => {
      if (selectedEnvironmentIds !== null && !selectedEnvironmentIds.has(id)) return [];
      const config = presentation.serverConfig;
      if (hiddenDrivers.size === 0 || config === null) return [[id, presentation] as const];
      return [
        [
          id,
          {
            ...presentation,
            serverConfig: {
              ...config,
              providers: config.providers.filter((provider) => isVisible(provider.driver)),
              usageLimitSources: config.usageLimitSources?.flatMap((source) => {
                const visible = filterUsageSource(source, hiddenDrivers, config.providers);
                return visible ? [visible] : [];
              }),
            },
          },
        ] as const,
      ];
    }),
  );
  return { hostView, selected };
}
