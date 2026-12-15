import { useAtomValue } from "@effect/atom-react";
import { organizerOptions } from "@t3tools/client-runtime/mtalk/workstreamEngine";
import type { EnvironmentId, WorkstreamStatus } from "@t3tools/contracts";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { useWorkstreams } from "./state";
import { refreshWorkstreamReader } from "./WorkstreamReader";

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
    if (result._tag === "Success") void refreshWorkstreamReader();
  };
  const label = active ? gt`Organizer model · ${{ machine }}` : gt`Workstreams · ${{ machine }}`;
  const current = options.find((o) => o.id === selected)?.label ?? status.model ?? gt`Unavailable`;
  const note = failed
    ? gt`Could not save. Check the connection and permissions.`
    : !canEdit
      ? gt`Read-only access`
      : null;
  const navigation = useNavigation();
  return (
    <View className="gap-1.5 px-4 py-3">
      <Text textRole="footnote" className="font-t3-medium text-foreground">
        {label}
      </Text>
      <Text textRole="caption" className="text-foreground-muted">
        {summary}
      </Text>
      {canEdit ? (
        <>
          <Text textRole="caption" className="text-foreground-muted">
            {warning}
          </Text>
          <Menu
            actions={options.map((o) => ({
              id: o.id,
              title: o.label,
              state: o.id === selected ? ("on" as const) : ("off" as const),
            }))}
            onPressAction={({ nativeEvent }) => void choose(nativeEvent.event)}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={label}
              disabled={saving}
              className="rounded-xl bg-subtle p-3"
            >
              <Text numberOfLines={2} textRole="footnote" className="text-foreground">
                {current} ▾
              </Text>
            </Pressable>
          </Menu>
        </>
      ) : null}
      {note ? (
        <Text textRole="caption" className="text-foreground-muted">
          {note}
        </Text>
      ) : null}
      {status.state !== "ready" && status.mode !== "manual" ? (
        <Pressable
          accessibilityRole="button"
          className="py-2"
          onPress={() => navigation.navigate("SettingsProviderAccounts")}
        >
          <Text textRole="footnote" className="text-foreground">{gt`Open Providers`}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
