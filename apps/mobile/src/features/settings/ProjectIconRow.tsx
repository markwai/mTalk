import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { projectFaviconResource } from "@t3tools/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, type ProjectIconOverride } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { isAutomaticProjectIcon, updateProjectIcons } from "../../lib/projectIcon";
import { assetEnvironment } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import { readEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProjectIconPickerSheet } from "./ProjectIconPickerSheet";

function writable(member: EnvironmentProject) {
  const machine = appAtomRegistry.get(
    environmentPresentations.presentationAtom(member.environmentId),
  );
  return (
    machine?.connection.phase === "connected" &&
    machine.serverConfig !== null &&
    readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope)
  );
}

export function ProjectIconRow(props: {
  readonly members: readonly EnvironmentProject[];
  readonly total: number;
  readonly representative: EnvironmentProject;
  readonly title: string;
  readonly writable: boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const update = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const blocked = props.writable
    ? null
    : gt`Connect all selected machines with write access or narrow the filter.`;
  const save = async (choice: ProjectIconOverride | null) => {
    if (pending.current || blocked) return false;
    pending.current = true;
    setSaving(true);
    try {
      const failed = await updateProjectIcons(
        props.members,
        choice,
        writable,
        async (member, input) => {
          const { environmentId } = member;
          const result = await update({ environmentId, input: { projectId: member.id, ...input } });
          if (result._tag === "Failure") {
            const error = squashAtomCommandFailure(result);
            return error instanceof Error
              ? (errorDisplayMessage(error, m) ?? error.message)
              : gt`An error occurred.`;
          }
          if (!input.projectIcon) {
            appAtomRegistry.refresh(
              assetEnvironment.createUrl({
                environmentId,
                input: { resource: projectFaviconResource(member.workspaceRoot, null) },
              }),
            );
          }
          return null;
        },
      );
      if (failed) {
        const reason =
          failed.error ?? gt`Connect all selected machines with write access or narrow the filter.`;
        const detail = failed.completed
          ? gt`Updated ${{ count: failed.completed }} of ${{ total: props.members.length }} checkouts.`
          : "";
        Dialog.alert(
          gt`Failed to update project icon`,
          [detail, failed.member.workspaceRoot, reason].filter(Boolean).join("\n"),
        );
        return false;
      }
      return true;
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };
  const current = props.representative.projectIcon;
  const iconLabel = isAutomaticProjectIcon(props.representative)
    ? gt`Automatic`
    : current?.kind === "lucide"
      ? current.name
      : current?.kind === "emoji"
        ? current.emoji
        : current?.kind === "monogram"
          ? current.text
          : (props.representative.faviconPath ?? gt`Automatic`);
  const summary =
    props.total > props.members.length
      ? gt`${{ icon: iconLabel }} · ${{ count: props.members.length }} of ${{ total: props.total }} checkouts`
      : iconLabel;
  return (
    <View className="gap-2 border-t border-border-subtle px-4 py-2">
      <View className="flex-row items-center gap-2">
        <Pressable
          className="min-h-[48px] min-w-0 flex-1 justify-center active:opacity-60 disabled:opacity-50"
          accessibilityRole="button"
          accessibilityLabel={gt`Choose icon`}
          accessibilityValue={{ text: summary }}
          accessibilityState={{ disabled: !!blocked || saving }}
          disabled={!!blocked || saving}
          onPress={() => setOpen(true)}
        >
          <AppText className="font-t3-medium text-base text-primary-text">{gt`Choose icon`}</AppText>
          <AppText
            className="text-sm text-foreground-muted"
            numberOfLines={1}
            ellipsizeMode="middle"
          >
            {summary}
          </AppText>
        </Pressable>
        {props.members.some((member) => !isAutomaticProjectIcon(member)) ? (
          <Button
            label={gt`Reset`}
            accessibilityLabel={gt`Reset to automatic`}
            disabled={!!blocked || saving}
            loading={saving && !open}
            tone="text"
            onPress={() => void save(null)}
          />
        ) : null}
      </View>
      {blocked ? <AppText className="pb-2 text-sm text-foreground-muted">{blocked}</AppText> : null}
      {open ? (
        <ProjectIconPickerSheet
          projectTitle={props.title}
          current={current}
          saving={saving}
          blocked={blocked}
          onDismiss={() => setOpen(false)}
          onSave={save}
        />
      ) : null}
    </View>
  );
}
