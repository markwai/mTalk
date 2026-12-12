import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { AddUsageLimitSourceDialog } from "../../components/settings/AddUsageLimitSourceDialog";
import { SettingsRow } from "../../components/settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../components/ui/alert-dialog";
import { Button } from "../../components/ui/button";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { DetectedUsageSources } from "./DetectedSources";
import { HubAccountsButton } from "./HubAccounts";
import { HubRoutingSettings } from "./HubRouting";

const CLI_PROXY_NAME = "CLI Proxy";

function RemoveSourceButton({
  label,
  onConfirm,
}: {
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>The saved connection and its credentials are removed from this environment.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

export function UsageHubPanel({
  environmentId,
  environmentLabel,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canEditSources = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const canManageHubOps = canEditSources && canWriteSettings;
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);

  if (!config) return null;
  const sources = config.settings.usageLimitSources;
  const entries = Object.entries(sources);
  const sourcesReadOnly = !canEditSources;
  const hubOpsReadOnly = !canManageHubOps;

  return (
    <section className="space-y-4 rounded-xl border bg-muted/15 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium">
            <T>Hubs & routing</T>
          </h2>
          <p className="text-xs text-muted-foreground">
            {gt`Manage CLIProxyAPI hubs, quota sources, and routing priority on ${{ environment: environmentLabel }}.`}
          </p>
        </div>
        {!sourcesReadOnly ? (
          <div className="flex flex-wrap gap-2">
            <Button size="xs" variant="outline" onClick={() => setAdding("cliproxy")}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Add hub</T>
            </Button>
            <Button size="xs" variant="outline" onClick={() => setAdding("http")}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Add HTTP source</T>
            </Button>
          </div>
        ) : null}
      </div>

      <div className="divide-y rounded-lg border bg-background">
        <DetectedUsageSources
          environmentId={environmentId}
          readOnly={hubOpsReadOnly}
          showOwnAgy={
            config.settings.mtalkUsageOwnAgySignIn === true ||
            !config.providers.some((provider) => provider.driver === "antigravity")
          }
        />
        {entries.length === 0 ? (
          <SettingsRow title={gt`No usage hubs or sources configured.`} />
        ) : (
          entries.map(([id, source]) => {
            const kindLabel = source.kind === "http" ? gt`HTTP quota source` : CLI_PROXY_NAME;
            const label = source.label?.trim() || source.url;
            return (
              <SettingsRow
                key={id}
                title={label}
                description={
                  <span className="break-all">
                    {source.enabled ? kindLabel : gt`${{ name: kindLabel }} · Disabled`}
                    {label !== source.url ? ` · ${source.url}` : ""}
                  </span>
                }
                control={
                  <div className="flex gap-2">
                    {source.kind === "cliproxy" ? (
                      <HubAccountsButton
                        environmentId={environmentId}
                        sourceId={id as UsageLimitSourceId}
                      />
                    ) : null}
                    {!sourcesReadOnly ? (
                      <RemoveSourceButton
                        label={label}
                        onConfirm={() => updateSettings({ usageLimitSources: { [id]: null } })}
                      />
                    ) : null}
                  </div>
                }
              />
            );
          })
        )}
      </div>

      <HubRoutingSettings environmentId={environmentId} readOnly={hubOpsReadOnly} />

      {adding && !sourcesReadOnly ? (
        <AddUsageLimitSourceDialog
          open
          kind={adding}
          onOpenChange={(open) => {
            if (!open) setAdding(null);
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </section>
  );
}
