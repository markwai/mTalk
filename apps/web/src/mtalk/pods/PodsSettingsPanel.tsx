import { useAtomValue } from "@effect/atom-react";
import { podOrganizerOptions } from "@t3tools/client-runtime/mtalk/pods";
import {
  DEFAULT_POD_SORT_ORDER,
  type EnvironmentId,
  type PodOrganizerStatus,
  type PodSortOrder,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { LayersIcon, Loader2Icon } from "lucide-react";
import { useState } from "react";

import { Button } from "../../components/ui/button";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { Switch } from "../../components/ui/switch";
import { toastManager } from "../../components/ui/toast";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "../../components/settings/settingsLayout";
import { useSearchableSetting } from "../../components/settings/settingsSearch";
import {
  useScopedSettings,
  useUpdateScopedSettings,
} from "../../components/settings/useScopedSettings";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { usePodsStore } from "./state";

export function PodsSettingsPanel() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const settings = useScopedSettings();
  const updateSettings = useUpdateScopedSettings();
  const statuses = usePodsStore((s) => s.statuses);
  const organizerId = usePodsStore((s) => s.organizerId);
  const organizing = usePodsStore((s) => s.organizing);
  const runOrganizeNow = usePodsStore((s) => s.runOrganizeNow);
  const environments = useEnvironments();

  const connectedMachines = [...statuses].filter(
    ([id, status]) =>
      status.mode !== undefined &&
      environments.presentationById.get(id)?.connection.phase === "connected",
  );

  const handleOrganizeNow = async () => {
    if (!runOrganizeNow || organizing) return;
    const feedback = await runOrganizeNow(true);
    if (!feedback) return;
    if (feedback.error) {
      toastManager.add({ type: "error", title: gt`Could not auto-group Pods` });
    } else if (feedback.placedCount > 0) {
      toastManager.add({
        type: "success",
        title: gt`Grouped ${{ count: feedback.placedCount }} threads into Pods`,
      });
    } else {
      toastManager.add({ type: "info", title: gt`No new Pod groupings found` });
    }
  };

  return (
    <SettingsPageContainer>
      <SettingsSection id="pods" title={gt`Pods`}>
        <SettingsRow
          {...setting("pods-enabled")}
          devicePreference
          description={
            <T>
              Show the Pods tab in the sidebar with collapsible thread groups, automatic topic
              grouping, and a top-level orchestrator chat for each Pod. Saved on this device.
            </T>
          }
          control={
            <Switch
              checked={settings.workstreamsEnabled}
              onCheckedChange={(workstreamsEnabled) => updateSettings({ workstreamsEnabled })}
              aria-label={gt`Enable Pods`}
            />
          }
        />

        <SettingsRow
          {...setting("pods-tint")}
          devicePreference
          description={gt`Tint each Pod and its member rows with the Pod's icon color.`}
          control={
            <Switch
              checked={settings.sidebarThreadGroupTint}
              onCheckedChange={(checked) =>
                updateSettings({ sidebarThreadGroupTint: Boolean(checked) })
              }
              aria-label={gt`Pod color background`}
            />
          }
        />

        <SettingsRow
          {...setting("pods-sort-order")}
          devicePreference
          description={gt`Choose whether Pods sort strictly by most recent finished work or pin unread and needs-you Pods above read ones.`}
          control={
            <Select
              value={settings.podSortOrder ?? DEFAULT_POD_SORT_ORDER}
              onValueChange={(value) => {
                if (value === "recent_done" || value === "unread_first") {
                  updateSettings({ podSortOrder: value as PodSortOrder });
                }
              }}
            >
              <SelectTrigger className="w-44" aria-label={gt`Pod sort order`}>
                <SelectValue>
                  {(settings.podSortOrder ?? DEFAULT_POD_SORT_ORDER) === "unread_first"
                    ? gt`Unread first`
                    : gt`Recent done`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="recent_done">{gt`Recent done`}</SelectItem>
                <SelectItem value="unread_first">{gt`Unread first`}</SelectItem>
              </SelectPopup>
            </Select>
          }
        />

        {settings.workstreamsEnabled && organizerId ? (
          <SettingsRow
            {...setting("pods-auto-group-now")}
            description={gt`Run deterministic PR/branch rules and topic clustering across ungrouped threads right now.`}
            control={
              <Button
                variant="outline"
                size="sm"
                disabled={organizing || !runOrganizeNow}
                onClick={() => void handleOrganizeNow()}
              >
                {organizing ? (
                  <Loader2Icon className="size-3.5 animate-spin" />
                ) : (
                  <LayersIcon className="size-3.5" />
                )}
                <span>{organizing ? gt`Grouping…` : gt`Auto-group now`}</span>
              </Button>
            }
          />
        ) : null}
      </SettingsSection>

      {settings.workstreamsEnabled ? (
        <SettingsSection id="pods-auto-grouping" title={gt`Automatic grouping`}>
          {connectedMachines.length === 0 ? (
            <div className="px-4 py-3 text-xs text-muted-foreground">
              <T>Connect a machine to choose Auto or Manual topic grouping.</T>
            </div>
          ) : (
            connectedMachines.map(([id, status]) => {
              const env = environments.presentationById.get(id);
              return (
                <MachinePodOrganizerRow
                  key={id}
                  environmentId={id}
                  status={status}
                  machine={env?.entry.target.label ?? id}
                  active={organizerId === id}
                />
              );
            })
          )}
        </SettingsSection>
      ) : null}
    </SettingsPageContainer>
  );
}

function MachinePodOrganizerRow({
  environmentId,
  status,
  machine,
  active,
}: {
  environmentId: EnvironmentId;
  status: PodOrganizerStatus;
  machine: string;
  active: boolean;
}) {
  const gt = useGT();
  const { options, selected, summary, warning } = podOrganizerOptions(status, useMessages());
  const canEdit = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const update = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const choose = async (id: string | null) => {
    const option = options.find((o) => o.id === id);
    if (!option || !canEdit || saving || selected === id) return;
    setSaving(true);
    const result = await update({
      environmentId,
      input: { patch: { workstreamModelSelection: option.value } },
    });
    setSaving(false);
    setFailed(result._tag !== "Success");
    if (result._tag === "Success") {
      void usePodsStore.getState().refreshStatuses?.();
    }
  };

  const label = active
    ? gt`Topic grouping · ${{ machine }} (Active)`
    : gt`Topic grouping · ${{ machine }}`;
  const current = options.find((o) => o.id === selected)?.label ?? status.model ?? gt`Unavailable`;

  return (
    <div className="space-y-2 px-4 py-3 text-xs text-muted-foreground">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-medium text-foreground">{label}</p>
          <p className="wrap-anywhere">{summary}</p>
        </div>
        {canEdit ? (
          <Select<string>
            value={selected}
            disabled={saving}
            onValueChange={(id) => void choose(id)}
          >
            <SelectTrigger size="sm" className="w-full sm:w-64" aria-label={label}>
              <SelectValue>{current}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              {options.map((o) => (
                <SelectItem key={o.id} value={o.id}>
                  <span className="max-w-sm whitespace-normal wrap-anywhere">{o.label}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        ) : (
          <span className="shrink-0 text-xs">{gt`Read-only access`}</span>
        )}
      </div>
      {canEdit ? <p className="text-2xs">{warning}</p> : null}
      {failed ? (
        <p role="status" className="text-destructive">
          {gt`Could not save. Check the connection and permissions.`}
        </p>
      ) : null}
      {status.state !== "ready" && status.mode !== "manual" ? (
        <Link className="inline-block underline" to="/settings/providers">
          {gt`Open Providers`}
        </Link>
      ) : null}
    </div>
  );
}
