import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import type { ProjectParityState } from "@t3tools/client-runtime/mtalk/projectParity";
import { getCloneDirectoryName } from "@t3tools/client-runtime/operations/projects";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { useGT } from "gt-react-native";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import type { EnvironmentPresentation } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { projectEnvironment } from "../../state/projects";
import { sourceControlEnvironment } from "../../state/sourceControl";
import { useAtomCommand } from "../../state/use-atom-command";
import type { MobileParityRow } from "./useProjectParity";

export function parityStateLabel(
  state: ProjectParityState,
  machine: string,
  gt: ReturnType<typeof useGT>,
): string {
  switch (state.kind) {
    case "scratch":
      return "";
    case "unknown":
      return gt`Checking ${{ machine }}…`;
    case "present":
      return gt`On ${{ machine }}`;
    case "offline":
      return state.projects.length > 0
        ? gt`On ${{ machine }} · offline, last known`
        : gt`Not on ${{ machine }} · offline, last known`;
    case "cloning":
      return state.clone.snapshot.percent === null
        ? gt`Cloning… · ${{ machine }}`
        : gt`Cloning ${{ percent: state.clone.snapshot.percent }}% · ${{ machine }}`;
    case "failed":
      return gt`Couldn't add to ${{ machine }}`;
    case "copying":
      return gt`On ${{ machine }}`;
    case "missing":
      switch (state.reason) {
        case "no-remote":
          return gt`No Git remote · can't be cloned`;
        case "repository-there":
          return gt`Repository is there`;
        case "not-allowed":
          return gt`Can't add from this device`;
        case "too-old":
          return gt`Update mTalk on ${{ machine }}`;
        case "can-add":
          return gt`Not on ${{ machine }}`;
      }
  }
}

function useAddParityProject(row: MobileParityRow) {
  const navigation = useNavigation();
  const source = row.group.memberProjects.find(
    (project) =>
      project.repositoryIdentity?.origin?.remoteUrl ||
      project.repositoryIdentity?.locator.remoteUrl,
  );
  const clone = [...row.states.values()].find((state) => "clone" in state);
  const remoteUrl = withoutRemoteUrlCredentials(
    source?.repositoryIdentity?.origin?.remoteUrl ??
      source?.repositoryIdentity?.locator.remoteUrl ??
      (clone && "clone" in clone ? clone.clone?.snapshot.remoteUrl : undefined) ??
      "",
  );
  return remoteUrl
    ? (environmentId: EnvironmentPresentation["environmentId"]) =>
        navigation.dispatch(
          StackActions.push("AddProjectDestination", {
            environmentId,
            remoteUrl,
            repositoryTitle: row.group.label,
            repositoryName: getCloneDirectoryName(remoteUrl),
            returnToSettings: true,
          }),
        )
    : undefined;
}

export function ProjectParityActions({
  state,
  machine,
  row,
  detailed = false,
}: {
  readonly state: ProjectParityState;
  readonly machine: EnvironmentPresentation;
  readonly row: MobileParityRow;
  readonly detailed?: boolean;
}) {
  const gt = useGT();
  const add = useAddParityProject(row);
  const cancel = useAtomCommand(sourceControlEnvironment.cancelProjectClone);
  const remove = useAtomCommand(projectEnvironment.delete);
  const canCancel = useAtomValue(
    sourceControlEnvironment.cancelProjectClone.permissionAtom(machine.environmentId),
  );
  const canRemove = useEnvironmentScope(machine.environmentId, AuthOrchestrationOperateScope);
  const canClone = useAtomValue(
    sourceControlEnvironment.startProjectClone.permissionAtom(machine.environmentId),
  );
  if (state.kind === "missing" && state.reason === "can-add" && add)
    return (
      <Button
        label={detailed ? gt`Add to this machine` : gt({ context: "verb, clones a project" })`Add`}
        size="compact"
        tone="secondary"
        onPress={() => add(machine.environmentId)}
      />
    );
  if (state.kind !== "cloning" && state.kind !== "failed") return null;
  const snapshot = state.clone.snapshot;
  const running = state.kind === "cloning";
  return (
    <View className="gap-2">
      {running && snapshot.stalled ? (
        <Text className="text-sm text-foreground-muted">{gt`No progress for a while`}</Text>
      ) : null}
      {detailed && snapshot.error ? (
        <>
          <Text className="text-sm text-danger-foreground" selectable>
            {snapshot.error}
          </Text>
          {/authentication|permission denied|publickey|could not read.*(?:username|password)|terminal prompts disabled|repository not found/i.test(
            snapshot.error,
          ) ? (
            <Text className="text-sm text-foreground-muted">
              {gt`Sign in under Settings → Source control on ${{ machine: machine.label }}, or use SSH, then Retry.`}
            </Text>
          ) : null}
        </>
      ) : null}
      <View className="flex-row flex-wrap gap-2">
        <Button
          label={running ? gt`Cancel` : gt({ context: "verb, retries the clone" })`Retry`}
          size="compact"
          disabled={running ? !canCancel : !canClone || !canRemove || !add}
          onPress={() => {
            if (running)
              void cancel({
                environmentId: machine.environmentId,
                input: { projectId: snapshot.projectId },
              });
            else add?.(machine.environmentId);
          }}
        />
        {!running && detailed ? (
          <>
            <Button
              label={gt`Remove project`}
              size="compact"
              disabled={!canRemove}
              onPress={() =>
                void remove({
                  environmentId: machine.environmentId,
                  input: { projectId: snapshot.projectId },
                })
              }
            />
          </>
        ) : null}
      </View>
    </View>
  );
}

export function ProjectParityHelp({ state }: { readonly state: ProjectParityState }) {
  const gt = useGT();
  const help =
    state.kind !== "missing"
      ? null
      : state.reason === "no-remote"
        ? gt`Publish the repository or add the folder by hand on the other machine.`
        : state.reason === "repository-there"
          ? gt`Add project on that machine and pick the subfolder.`
          : state.reason === "not-allowed"
            ? gt`Change this device's access under Settings → Sharing & access on that machine.`
            : state.reason === "can-add"
              ? gt`Adding clones the repository there with that machine's own Git sign-in.`
              : null;
  return help ? <Text className="text-sm text-foreground-muted">{help}</Text> : null;
}
