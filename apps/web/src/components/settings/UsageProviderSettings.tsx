import { HubAccountsButton } from "../../mtalk/usage/HubAccounts";
import { HubRoutingSettings } from "../../mtalk/usage/HubRouting";
import type { UsageLimitSourceId } from "@t3tools/contracts";
import { DetectedUsageSources } from "../../mtalk/usage/DetectedSources";
import type { EnvironmentId, UnifiedSettings } from "@t3tools/contracts";
import { T, part, plural, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { AddUsageLimitSourceDialog } from "./AddUsageLimitSourceDialog";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsRow } from "./settingsLayout";
import { FoldedSettingsSection } from "./FoldedSettingsSection";

const CLI_PROXY_NAME = "CLI Proxy";

export function UsageProviderSettings({
  environmentId,
  environmentLabel,
  sources,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly sources: UnifiedSettings["usageLimitSources"];
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [adding, setAdding] = useState<"cliproxy" | "http" | null>(null);
  const entries = Object.entries(sources);
  const sourceSummary =
    entries.length === 0
      ? gt`No sources configured`
      : gt`${plural(
          { count: entries.length },
          {
            one: part`${{ count: entries.length }} source`,
            other: part`${{ count: entries.length }} sources`,
          },
        )}`;

  return (
    <>
      <FoldedSettingsSection
        id={searchableSetting("usage-providers").id}
        title={gt`Usage sources`}
        summary={sourceSummary}
        preserveContent
      >
        {!readOnly ? (
          <div className="flex flex-wrap gap-2 px-3 py-3 sm:px-4">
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
        <DetectedUsageSources environmentId={environmentId} readOnly={readOnly} />
        {entries.length === 0 ? (
          <SettingsRow title={gt`No usage sources configured.`} />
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
                    {!readOnly ? (
                      <RemoveUsageProviderButton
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
        <HubRoutingSettings environmentId={environmentId} readOnly={readOnly} />
      </FoldedSettingsSection>
      {adding && !readOnly ? (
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
    </>
  );
}

function RemoveUsageProviderButton({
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
