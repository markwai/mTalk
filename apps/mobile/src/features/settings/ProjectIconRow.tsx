import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { projectFaviconResource } from "@t3tools/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope, type ProjectIconOverride } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { AppText } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { isAutomaticProjectIcon } from "../../lib/projectIcon";
import { assetEnvironment } from "../../state/assets";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { projectEnvironment } from "../../state/projects";
import {
  canWriteProjectIcon,
  pendingProjectIconsAtom,
  projectIconsPending,
  updateProjectIcons,
} from "../../state/projectIconUpdates";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { SettingsTarget } from "./settings-environment-filter";
import { ProjectIconPickerSheet } from "./ProjectIconPickerSheet";

function writable(member: EnvironmentProject) {
  const machine = appAtomRegistry.get(
    environmentPresentations.presentationAtom(member.environmentId),
  );
  return canWriteProjectIcon(
    machine,
    readEnvironmentScope(member.environmentId, AuthOrchestrationOperateScope),
  );
}

export function ProjectIconRow(props: {
  readonly members: readonly EnvironmentProject[];
  readonly total: number;
  readonly representative: EnvironmentProject;
  readonly title: string;
  readonly connectedTargets: readonly SettingsTarget[];
  readonly renderOverview: (iconRow: ReactNode) => ReactNode;
}) {
  const gt = useGT();
  // A filter change can change the icon targets without changing the rename targets.
  const scope = JSON.stringify(props.members.map(({ environmentId, id }) => [environmentId, id]));
  const [openScope, setOpenScope] = useState<string | null>(null);
  const open = openScope === scope;
  if (openScope !== null && !open) setOpenScope(null);
  const saving = useAtomValue(pendingProjectIconsAtom, (pending) =>
    projectIconsPending(props.members, pending),
  );
  const permitted = useEnvironmentsWithScope(props.members, AuthOrchestrationOperateScope);
  const update = useAtomCommand(projectEnvironment.update, { reportFailure: false });
  const blocked = props.members.every(({ environmentId }) =>
    canWriteProjectIcon(
      props.connectedTargets.find((target) => target.environmentId === environmentId),
      permitted.has(environmentId),
    ),
  )
    ? null
    : gt`Connect all selected machines with write access or narrow the filter.`;
  const save = async (choice: ProjectIconOverride | null) => {
    if (saving || blocked) return false;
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
    if (failed === "pending") return false;
    if (failed) {
      const machine = appAtomRegistry.get(
        environmentPresentations.presentationAtom(failed.member.environmentId),
      );
      const reason =
        failed.error ?? gt`Connect all selected machines with write access or narrow the filter.`;
      const detail = failed.completed
        ? gt`Updated ${{ count: failed.completed }} of ${{ total: props.members.length }} checkouts.`
        : "";
      Dialog.alert(
        gt`Failed to update project icon`,
        [
          detail,
          machine?.entry.target.label ?? failed.member.environmentId,
          failed.member.workspaceRoot,
          reason,
        ]
          .filter(Boolean)
          .join("\n"),
      );
      return false;
    }
    return true;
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
  const row = (
    <View className="gap-2 border-t border-border-subtle px-4 py-2">
      <View className="flex-row items-center gap-2">
        <Pressable
          className="min-h-[48px] min-w-0 flex-1 justify-center active:opacity-60 disabled:opacity-50"
          accessibilityRole="button"
          accessibilityLabel={gt`Choose icon`}
          accessibilityValue={{ text: summary }}
          accessibilityState={{ disabled: !!blocked || saving }}
          disabled={!!blocked || saving}
          onPress={() => setOpenScope(scope)}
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
    </View>
  );
  return (
    <>
      {props.renderOverview(row)}
      {open ? (
        <ProjectIconPickerSheet
          projectTitle={props.title}
          current={current}
          saving={saving}
          blocked={blocked}
          onDismiss={() => setOpenScope(null)}
          onSave={save}
        />
      ) : null}
    </>
  );
}
