import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import {
  hubAccountSummary,
  hubProviderForDriver,
  providerHubSources,
} from "@t3tools/client-runtime/mtalk/usage/hubAccounts";
import { Link } from "@tanstack/react-router";
import { T, useMessages, useGT } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import { Button } from "../../components/ui/button";
import { serverEnvironment } from "../../state/server";
import { HubAccountsButton } from "./HubAccounts";
import { SettingsRow, SettingsSection } from "../../components/settings/settingsLayout";
import { RedactedSensitiveText } from "../../components/settings/RedactedSensitiveText";

export function ProviderHubAccounts({
  environmentId,
  liveProvider,
  mode,
}: {
  readonly environmentId: EnvironmentId;
  readonly liveProvider: ServerProvider;
  readonly mode: "list" | "editor";
}) {
  const gt = useGT();
  const m = useMessages();
  const config = serverEnvironment.configValueAtom(environmentId);
  const configured = useAtomValue(config, (value) =>
    value?.mtalkHubAccounts ? value.settings.usageLimitSources : undefined,
  );
  const readings = useAtomValue(config, (value) => value?.usageLimitSources);
  const provider = hubProviderForDriver(liveProvider.driver);
  if (!provider || !configured) return null;
  const sources = providerHubSources(liveProvider, readings ?? [], configured);
  if (!sources.length) return null;
  if (mode === "list")
    return (
      <span className="mt-1 block text-xs text-muted-foreground">
        {hubAccountSummary(sources, m)}
      </span>
    );

  return (
    <>
      {sources.map((source) => {
        const summary = hubAccountSummary([source], m);
        const manage = source.error ? null : (
          <div className="flex items-center gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              render={<Link to="/usage" search={{ view: "limits", environmentId }} />}
            >
              <T>Usage</T>
            </Button>
            <HubAccountsButton
              environmentId={environmentId}
              sourceId={source.id}
              provider={provider}
              label={gt`Manage`}
            />
          </div>
        );
        const error = source.error ? (
          <span className="text-destructive">{source.error}</span>
        ) : null;
        const rows = source.accounts?.map((account) => (
          <span
            key={account.identity + account.id}
            className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 py-0.5 text-xs text-muted-foreground"
          >
            <RedactedSensitiveText
              value={account.identity}
              ariaLabel={gt`Toggle account email visibility`}
              revealTooltip={gt`Click to reveal email`}
              hideTooltip={gt`Click to hide email`}
              className="relative max-w-full truncate pointer-events-auto"
            />
            <span className="flex items-center gap-1.5">
              {account.plan}
              <span
                aria-hidden
                className={
                  account.disabled
                    ? "size-1.5 rounded-full bg-muted-foreground/50"
                    : "size-1.5 rounded-full bg-success"
                }
              />
              {account.disabled ? <T>Off</T> : <T>On</T>}
            </span>
          </span>
        ));
        return (
          <SettingsSection
            key={source.id}
            title={sources.length === 1 ? gt`Accounts` : gt`Accounts · ${{ hub: source.label }}`}
          >
            <SettingsRow title={summary} description={error} control={manage}>
              {rows?.length ? (
                <div className="mt-2 border-t border-border/50 py-2">{rows}</div>
              ) : null}
            </SettingsRow>
          </SettingsSection>
        );
      })}
    </>
  );
}
