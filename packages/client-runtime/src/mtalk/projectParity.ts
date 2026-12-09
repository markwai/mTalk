import {
  repositoryGroupingKeyOf,
  type EnvironmentId,
  type ProjectCloneSnapshot,
} from "@t3tools/contracts";
import { normalizeGitRemoteUrl } from "@t3tools/shared/git";
import type { EnvironmentProject } from "../state/models.ts";

export type ParityProject = Pick<
  EnvironmentProject,
  "id" | "environmentId" | "workspaceRoot" | "repositoryIdentity"
>;
export interface ProjectParityGroup {
  readonly projectKey: string;
  readonly isScratch?: boolean;
  readonly memberProjects: readonly ParityProject[];
}
export interface ProjectParityMachine {
  readonly environmentId: EnvironmentId;
  readonly connected: boolean;
  readonly hasSnapshot: boolean;
  readonly canClone: boolean;
  readonly supportsClone: boolean | undefined;
  readonly paired?: boolean;
}
export interface ProjectParityClone {
  readonly environmentId: EnvironmentId;
  readonly snapshot: ProjectCloneSnapshot;
  readonly copyingFiles?: boolean;
}
export type ProjectParityState =
  | {
      readonly kind: "present";
      readonly projects: readonly ParityProject[];
      readonly clone?: ProjectParityClone;
    }
  | {
      readonly kind: "missing";
      readonly reason: "can-add" | "no-remote" | "repository-there" | "not-allowed" | "too-old";
    }
  | { readonly kind: "cloning"; readonly clone: ProjectParityClone }
  | { readonly kind: "failed"; readonly clone: ProjectParityClone }
  | { readonly kind: "copying"; readonly clone: ProjectParityClone }
  | { readonly kind: "offline"; readonly projects: readonly ParityProject[] }
  | { readonly kind: "unknown" }
  | { readonly kind: "scratch" };

function parityRepositoryKey(project: ParityProject) {
  return project.repositoryIdentity ? repositoryGroupingKeyOf(project.repositoryIdentity) : null;
}

function relativePath(project: ParityProject) {
  const root = project.repositoryIdentity?.rootPath?.replaceAll("\\", "/").replace(/\/+$/, "");
  const path = project.workspaceRoot.replaceAll("\\", "/").replace(/\/+$/, "");
  return root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : "";
}

export function parityStateIsMissing(state: ProjectParityState) {
  return (
    state.kind === "missing" ||
    state.kind === "cloning" ||
    state.kind === "failed" ||
    state.kind === "copying" ||
    (state.kind === "offline" && state.projects.length === 0)
  );
}

export function buildProjectParity<T extends ProjectParityGroup>(
  groups: readonly T[],
  machines: readonly ProjectParityMachine[],
  clones: readonly ProjectParityClone[],
) {
  const projects = [
    ...new Map(
      groups
        .flatMap((group) => group.memberProjects)
        .map((project) => [`${project.environmentId}:${project.id}`, project]),
    ).values(),
  ];
  const pairedMachines = machines.filter((machine) => machine.paired !== false);
  const rows = groups
    .filter(
      (group) =>
        group.isScratch ||
        group.memberProjects.some(
          (project) =>
            project.repositoryIdentity ||
            !clones.some(
              (clone) =>
                clone.environmentId === project.environmentId &&
                clone.snapshot.projectId === project.id &&
                groups.some(
                  (other) =>
                    other !== group &&
                    other.memberProjects.some((member) => {
                      const identity = member.repositoryIdentity;
                      const remote = identity?.origin?.remoteUrl ?? identity?.locator.remoteUrl;
                      return (
                        remote &&
                        normalizeGitRemoteUrl(remote) ===
                          normalizeGitRemoteUrl(clone.snapshot.remoteUrl)
                      );
                    }),
                ),
            ),
        ),
    )
    .map((group) => {
      const representative = group.memberProjects[0];
      const key = representative ? parityRepositoryKey(representative) : null;
      const subdirectory =
        key && representative && group.projectKey === `${key}::${relativePath(representative)}`
          ? relativePath(representative)
          : "";
      const remoteUrls = new Set(
        group.memberProjects.flatMap((project) => {
          const identity = project.repositoryIdentity;
          const remote = identity?.origin?.remoteUrl ?? identity?.locator.remoteUrl;
          return remote ? [normalizeGitRemoteUrl(remote)] : [];
        }),
      );
      const states = new Map<EnvironmentId, ProjectParityState>(
        pairedMachines.map((machine) => {
          const matching = projects.filter(
            (project) =>
              project.environmentId === machine.environmentId &&
              (key
                ? parityRepositoryKey(project) === key
                : group.memberProjects.some(
                    (member) =>
                      member.environmentId === project.environmentId && member.id === project.id,
                  )),
          );
          const checkouts = subdirectory
            ? matching.filter((project) => relativePath(project) === subdirectory)
            : matching;
          const matchingClones = clones.filter(
            (record) =>
              record.environmentId === machine.environmentId &&
              (group.memberProjects.some(
                (project) =>
                  project.environmentId === record.environmentId &&
                  project.id === record.snapshot.projectId,
              ) ||
                remoteUrls.has(normalizeGitRemoteUrl(record.snapshot.remoteUrl))),
          );
          matchingClones.sort((a, b) => b.snapshot.sequence - a.snapshot.sequence);
          const clone =
            matchingClones.find((record) => record.snapshot.phase === "running") ??
            matchingClones.find((record) => record.copyingFiles) ??
            matchingClones[0];
          if (clone?.snapshot.phase === "done" && !subdirectory) {
            const completed = projects.find(
              (project) =>
                project.environmentId === machine.environmentId &&
                project.id === clone.snapshot.projectId,
            );
            if (completed && !checkouts.includes(completed)) checkouts.push(completed);
          }
          const state: ProjectParityState = group.isScratch
            ? { kind: "scratch" }
            : !machine.hasSnapshot || (machine.connected && machine.supportsClone === undefined)
              ? { kind: "unknown" }
              : !machine.connected
                ? { kind: "offline", projects: checkouts }
                : clone?.snapshot.phase === "running"
                  ? { kind: "cloning", clone }
                  : clone?.copyingFiles
                    ? { kind: "copying", clone }
                    : checkouts.length > 0
                      ? { kind: "present", projects: checkouts, ...(clone ? { clone } : {}) }
                      : clone && clone.snapshot.phase !== "done"
                        ? { kind: "failed", clone }
                        : {
                            kind: "missing",
                            reason:
                              subdirectory && matching.length > 0
                                ? "repository-there"
                                : remoteUrls.size === 0
                                  ? "no-remote"
                                  : !machine.canClone
                                    ? "not-allowed"
                                    : !machine.supportsClone
                                      ? "too-old"
                                      : "can-add",
                          };
          return [machine.environmentId, state];
        }),
      );
      return {
        group,
        states,
        missingCount: [...states.values()].filter(parityStateIsMissing).length,
      };
    });
  return {
    rows,
    missingCount: rows.filter((row) => row.missingCount > 0).length,
    missingByMachine: new Map(
      pairedMachines.map((machine) => [
        machine.environmentId,
        rows.filter((row) => parityStateIsMissing(row.states.get(machine.environmentId)!)).length,
      ]),
    ),
    unpairedMachines: machines.filter((machine) => machine.paired === false),
  };
}
