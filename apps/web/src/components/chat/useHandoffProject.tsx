import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  MTALK_APP_PROJECT_ID,
  type ProjectId,
  repositoryGroupingKeyOf,
  type ScopedThreadRef,
  type ThreadHandoffProjectChoice,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { useAddProjectTargets } from "~/hooks/useAddProjectTargets";
import { useLogicalProjectEnvironments } from "~/hooks/useLogicalProjectEnvironments";
import { useProject, useProjects, useThreadWorkspace } from "~/state/entities";
import {
  EMPTY_PROJECT_CLONE_STATUS_ATOM,
  environmentProjectCloneStatusAtom,
} from "~/state/projectClones";
import { openAddProjectToMachine } from "../AddProjectToMachineDialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const CREATE_SCRATCH_VALUE = "__mtalk_create_scratch__";

export function useHandoffProject(
  threadRef: ScopedThreadRef,
  targetId: EnvironmentId | undefined,
  needsProject: boolean,
  disabled: boolean,
  projectChoices?: ReadonlyArray<ThreadHandoffProjectChoice>,
  options?: {
    readonly conversationOnly?: boolean;
    readonly scratchChoiceAvailable?: boolean;
  },
) {
  const gt = useGT();
  const workspace = useThreadWorkspace(threadRef);
  const source = useProject(
    workspace ? { environmentId: threadRef.environmentId, projectId: workspace.projectId } : null,
  );
  const projects = useProjects();
  const cloneTargets = useAddProjectTargets(source, useLogicalProjectEnvironments(source, false));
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
  const baseCandidates: ReadonlyArray<ThreadHandoffProjectChoice> =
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
          .toSorted((a, b) => Number(b.isScratch === true) - Number(a.isScratch === true));
  const hasExistingScratch = baseCandidates.some((candidate) => candidate.isScratch === true);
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
    : (baseCandidates.find((candidate) => pickedValue === candidate.id) ??
      (matches.length === 1 ? matches[0] : undefined));
  const scratch = pickedSyntheticScratch || project?.isScratch === true;

  const clone =
    !conversationOnly &&
    needsProject &&
    project === undefined &&
    !scratch &&
    source !== null &&
    cloneTargets.some((target) => target.environmentId === targetId) &&
    targetId !== undefined
      ? (onReady: (projectId: ProjectId) => void) =>
          openAddProjectToMachine({
            projectRef: { projectId: source.id, environmentId: source.environmentId },
            targetEnvironmentId: targetId,
            onReady: (target) => onReady(target.projectId),
          })
      : undefined;

  const selectValue = pickedSyntheticScratch ? CREATE_SCRATCH_VALUE : (project?.id ?? null);
  const selectLabel = pickedSyntheticScratch
    ? gt`No project`
    : (project?.title ?? gt`Choose a project`);

  return {
    projectId: pickedSyntheticScratch ? undefined : project?.id,
    scratch,
    clone,
    picker:
      needsProject && (showSyntheticScratch || baseCandidates.length > 0) ? (
        <Select
          value={selectValue}
          disabled={disabled}
          onValueChange={(value) => {
            if (value && targetId) setPicked({ environmentId: targetId, value });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Choose a project`}>
            <SelectValue>{selectLabel}</SelectValue>
          </SelectTrigger>
          <SelectPopup alignItemWithTrigger={false}>
            {showSyntheticScratch ? (
              <SelectItem value={CREATE_SCRATCH_VALUE}>{gt`No project`}</SelectItem>
            ) : null}
            {baseCandidates.map((candidate) => (
              <SelectItem key={candidate.id} value={candidate.id}>
                {candidate.isScratch
                  ? candidate.title
                  : `${candidate.title} · ${candidate.workspaceRoot}`}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      ) : null,
  };
}
