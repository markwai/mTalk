import { useAtomValue } from "@effect/atom-react";
import { StackActions, useNavigation } from "@react-navigation/native";
import {
  getCloneDirectoryName,
  projectSubdirectory,
} from "@t3tools/client-runtime/operations/projects";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type EnvironmentId,
  MTALK_APP_PROJECT_ID,
  repositoryGroupingKeyOf,
  type ScopedThreadRef,
  type ThreadHandoffProjectChoice,
  type TurnItemId,
} from "@t3tools/contracts";
import { withoutRemoteUrlCredentials } from "@t3tools/shared/cloneUrl";
import { useGT } from "gt-react-native";
import { useState } from "react";

import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { useProject, useProjects, useThreadShell } from "../../state/entities";
import {
  EMPTY_PROJECT_CLONE_STATUS_ATOM,
  environmentProjectCloneStatusAtom,
} from "../../state/projectClones";
import { useEnvironmentScope } from "../../state/session";
import { SettingsSection } from "../settings/components/SettingsSection";

const CREATE_SCRATCH_VALUE = "__mtalk_create_scratch__";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>,
  turnItemId?: TurnItemId,
  /** Adding the project sets the composer's machine pick instead of moving the thread now. */
  holdUntilSend?: { readonly linksOnSend: boolean },
  options?: {
    readonly conversationOnly?: boolean;
    readonly scratchChoiceAvailable?: boolean;
  },
) {
  const gt = useGT();
  const navigation = useNavigation();
  const thread = useThreadShell(threadRef);
  const source = useProject(
    thread ? { environmentId: threadRef.environmentId, projectId: thread.projectId } : null,
  );
  const projects = useProjects();
  const mayClone = useEnvironmentScope(targetId ?? null, AuthSourceControlWriteScope);
  const mayCreate = useEnvironmentScope(targetId ?? null, AuthOrchestrationOperateScope);
  const [picked, setPicked] = useState<{
    readonly environmentId: EnvironmentId;
    readonly value: string;
  }>();
  const conversationOnly = options?.conversationOnly === true;
  const scratchChoiceAvailable = options?.scratchChoiceAvailable === true;
  const targetCloneStatus = useAtomValue(
    needsProject && targetId !== undefined
      ? environmentProjectCloneStatusAtom(targetId)
      : EMPTY_PROJECT_CLONE_STATUS_ATOM,
  );
  const clonesKnown = Array.isArray(targetCloneStatus);
  const unfinishedCloneIds = clonesKnown
    ? new Set(
        targetCloneStatus.filter((clone) => clone.phase !== "done").map((clone) => clone.projectId),
      )
    : undefined;
  const synced =
    needsProject && clonesKnown
      ? projects.filter(
          (project) =>
            project.environmentId === targetId &&
            project.id !== MTALK_APP_PROJECT_ID &&
            project.archivedAt == null &&
            !unfinishedCloneIds?.has(project.id),
        )
      : [];
  const candidates: ReadonlyArray<ThreadHandoffProjectChoice> =
    needsProject && projectChoices
      ? [
          ...projectChoices,
          ...synced
            .filter(
              (project) =>
                !projectChoices.some(({ id }) => id === project.id) && !project.isScratch,
            )
            .map((project) => ({
              id: project.id,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
            })),
        ]
      : synced
          .filter((project) => !project.isScratch || (conversationOnly && scratchChoiceAvailable))
          .map((project) => ({
            id: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            ...(project.isScratch ? { isScratch: true as const } : {}),
          }))
          .sort((a, b) => Number(b.isScratch === true) - Number(a.isScratch === true));
  const hasExistingScratch = candidates.some((candidate) => candidate.isScratch === true);
  const showSyntheticScratch = needsProject && scratchChoiceAvailable && !hasExistingScratch;
  const key =
    !conversationOnly && source?.repositoryIdentity
      ? repositoryGroupingKeyOf(source.repositoryIdentity)
      : undefined;
  const matches =
    key && !projectChoices
      ? synced.filter(
          (project) =>
            project.repositoryIdentity != null &&
            repositoryGroupingKeyOf(project.repositoryIdentity) === key,
        )
      : [];
  const pickedValue =
    picked !== undefined && picked.environmentId === targetId ? picked.value : undefined;
  const pickedSyntheticScratch = showSyntheticScratch && pickedValue === CREATE_SCRATCH_VALUE;
  const project = pickedSyntheticScratch
    ? undefined
    : (candidates.find((candidate) => pickedValue === candidate.id) ??
      (matches.length === 1 ? matches[0] : undefined));
  const scratch = pickedSyntheticScratch || project?.isScratch === true;
  const remoteUrl = withoutRemoteUrlCredentials(
    source?.repositoryIdentity?.origin?.remoteUrl ??
      source?.repositoryIdentity?.locator.remoteUrl ??
      "",
  );

  return {
    projectId: pickedSyntheticScratch ? undefined : project?.id,
    scratch,
    clone:
      !conversationOnly &&
      needsProject &&
      project === undefined &&
      !scratch &&
      targetId &&
      mayClone &&
      mayCreate &&
      remoteUrl
        ? () =>
            navigation.dispatch(
              StackActions.push("AddProjectDestination", {
                environmentId: targetId,
                remoteUrl,
                repositoryTitle: source?.title,
                repositoryName: getCloneDirectoryName(remoteUrl),
                subdirectory: source
                  ? projectSubdirectory(source.repositoryIdentity?.rootPath, source.workspaceRoot)
                  : "",
                handoff: {
                  ...threadRef,
                  turnItemId,
                  ...(holdUntilSend === undefined ? {} : { holdUntilSend }),
                },
              }),
            )
        : undefined,
    picker:
      needsProject && (showSyntheticScratch || candidates.length > 0) ? (
        <SettingsSection title={gt`Choose a project`}>
          {showSyntheticScratch ? (
            <ListChoiceRow
              label={gt`No project`}
              selected={pickedSyntheticScratch}
              separated={false}
              disabled={disabled}
              onPress={() => {
                if (targetId) setPicked({ environmentId: targetId, value: CREATE_SCRATCH_VALUE });
              }}
            />
          ) : null}
          {candidates.map((candidate, index) => (
            <ListChoiceRow
              key={candidate.id}
              label={candidate.title}
              description={candidate.isScratch ? undefined : candidate.workspaceRoot}
              selected={!pickedSyntheticScratch && project?.id === candidate.id}
              separated={showSyntheticScratch || index > 0}
              disabled={disabled}
              onPress={() => {
                if (targetId) setPicked({ environmentId: targetId, value: candidate.id });
              }}
            />
          ))}
        </SettingsSection>
      ) : null,
  };
}
