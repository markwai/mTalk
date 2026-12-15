import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthFilesystemReadScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type UsageLimitSourceId,
} from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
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
import { usageCommandError } from "@t3tools/client-runtime/mtalk/usage/detection";
import { useAtomCommand } from "../../state/use-atom-command";
import { usageSourceAtoms } from "./state";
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
  const m = useMessages();
  const canRead = useEnvironmentScope(environmentId, AuthFilesystemReadScope);
  const test = useAtomCommand(usageSourceAtoms.testSource, { reportFailure: false });
  const canTest = useAtomValue(usageSourceAtoms.testSource.permissionAtom(environmentId));
  const [testing, setTesting] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ id: string; message: string } | null>(null);
  const [editing, setEditing] = useState<UsageLimitSourceId | undefined>();
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);

  if (!config) return null;
  const sources = config.settings.usageLimitSources;
  const entries = Object.entries(sources);
  const advanced = config.environment.capabilities.usageControls === true;
  const sourcesReadOnly = !canEditSources;
  const hubOpsReadOnly = !canManageHubOps;

  return (
    <section className="space-y-4 rounded-xl border bg-muted/15 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium">
            <T>Usage sources</T>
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
                    {feedback?.id === id ? (
                      <span role="status" className="block">
                        {feedback.message}
                      </span>
                    ) : null}
                  </span>
                }
                control={
                  <div className="flex flex-wrap gap-2">
                    {canTest && advanced ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!!testing}
                        onClick={async () => {
                          setTesting(id);
                          const result = await test({
                            environmentId,
                            input: { sourceId: id as UsageLimitSourceId },
                          });
                          setTesting(null);
                          setFeedback({
                            id,
                            message:
                              result._tag === "Success"
                                ? result.value.accounts
                                  ? gt`Connected`
                                  : gt`Connected, no readings yet.`
                                : (usageCommandError(result, m) ?? gt`Test failed`),
                          });
                        }}
                      >
                        {testing === id ? gt`Testing…` : gt`Test`}
                      </Button>
                    ) : null}
                    {!sourcesReadOnly &&
                    (!source.managementKeyFile || (canRead && canManageHubOps)) ? (
                      <>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            setEditing(id as UsageLimitSourceId);
                            setAdding(source.kind);
                            setFeedback(null);
                          }}
                        >
                          <T>Edit</T>
                        </Button>
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            setFeedback(null);
                            updateSettings({
                              usageLimitSources: { [id]: { ...source, enabled: !source.enabled } },
                            });
                          }}
                        >
                          {source.enabled ? gt`Disable` : gt`Enable`}
                        </Button>
                      </>
                    ) : null}
                    {source.enabled && source.kind === "cliproxy" ? (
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

      {entries.some(([, source]) => source.kind === "cliproxy") ||
      config.settings.mtalkHubRoutingLocalPolicy ? (
        <HubRoutingSettings environmentId={environmentId} readOnly={hubOpsReadOnly} />
      ) : null}

      {adding && !sourcesReadOnly ? (
        <AddUsageLimitSourceDialog
          open
          kind={adding}
          allowFile={advanced && canRead && canManageHubOps}
          editId={editing}
          onOpenChange={(open) => {
            if (!open) {
              setAdding(null);
              setEditing(undefined);
            }
          }}
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          sources={sources}
        />
      ) : null}
    </section>
  );
}
