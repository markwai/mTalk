import { useAtomValue } from "@effect/atom-react";
import { organizerOptions } from "@t3tools/client-runtime/mtalk/workstreamEngine";
import type { EnvironmentId, WorkstreamStatus } from "@t3tools/contracts";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "../../components/ui/select";
import { useWorkstreams } from "./hooks";

export function OrganizerSettings({ compact = false }: { compact?: boolean }) {
  const { machineStatuses, environments, organizer, enabled } = useWorkstreams();
  if (!enabled) return null;
  return [...machineStatuses].map(([id, status]) => {
    const env = environments.presentationById.get(id);
    if (
      !status.mode ||
      env?.connection.phase !== "connected" ||
      (compact && (organizer !== id || status.state === "ready" || status.mode === "manual"))
    )
      return null;
    return (
      <MachineOrganizer
        key={id}
        environmentId={id}
        status={status}
        machine={env.entry.target.label}
        active={organizer === id}
      />
    );
  });
}

function MachineOrganizer({
  environmentId,
  status,
  machine,
  active,
}: {
  environmentId: EnvironmentId;
  status: WorkstreamStatus;
  machine: string;
  active: boolean;
}) {
  const gt = useGT();
  const { options, selected, summary, warning } = organizerOptions(status, useMessages());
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
  };
  const label = active ? gt`Organizer model · ${{ machine }}` : gt`Workstreams · ${{ machine }}`;
  const current = options.find((o) => o.id === selected)?.label ?? status.model ?? gt`Unavailable`;
  const note = failed
    ? gt`Could not save. Check the connection and permissions.`
    : !canEdit
      ? gt`Read-only access`
      : null;
  return (
    <div className="min-w-0 space-y-1.5 p-3 text-xs text-muted-foreground">
      <p className="font-medium text-foreground">{label}</p>
      <p className="wrap-anywhere">{summary}</p>
      {canEdit ? (
        <>
          <p>{warning}</p>
          <Select<string>
            value={selected}
            disabled={saving}
            onValueChange={(id) => void choose(id)}
          >
            <SelectTrigger size="sm" aria-label={label}>
              <SelectValue>{current}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {options.map((o) => (
                <SelectItem key={o.id} value={o.id}>
                  <span className="max-w-sm whitespace-normal wrap-anywhere">{o.label}</span>
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </>
      ) : null}
      {note ? <p role="status">{note}</p> : null}
      {status.state !== "ready" && status.mode !== "manual" ? (
        <Link className="block underline" to="/settings/providers">{gt`Open Providers`}</Link>
      ) : null}
    </div>
  );
}
