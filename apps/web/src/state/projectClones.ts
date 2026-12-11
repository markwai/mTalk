import { useAtomValue } from "@effect/atom-react";
import { parseScopedProjectKey, scopedProjectKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  ProjectCloneSnapshot,
  ProjectId,
  ScopedProjectRef,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { create } from "zustand";

import { environmentServerConfigsAtom } from "./server";
import { sourceControlEnvironment } from "./sourceControl";

const EMPTY_CLONES: ReadonlyArray<ProjectCloneSnapshot> = [];
const EMPTY_CLONE_ATOM = Atom.make<ProjectCloneSnapshot | null>(null).pipe(
  Atom.withLabel("web-project-clone:empty"),
);

export const environmentProjectClonesAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ReadonlyArray<ProjectCloneSnapshot> => {
    if (!get(environmentServerConfigsAtom).has(environmentId)) return EMPTY_CLONES;
    const result = get(sourceControlEnvironment.projectClones({ environmentId, input: {} }));
    return AsyncResult.getOrElse(result, () => EMPTY_CLONES);
  }).pipe(Atom.withLabel(`web-project-clones:${environmentId}`)),
);

export type ProjectClonesStatus = ReadonlyArray<ProjectCloneSnapshot> | "loading" | "failed";

export const environmentProjectCloneStatusAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): ProjectClonesStatus => {
    if (!get(environmentServerConfigsAtom).has(environmentId)) return "loading";
    const result = get(sourceControlEnvironment.projectClones({ environmentId, input: {} }));
    if (result._tag === "Initial") return "loading";
    if (result._tag === "Failure") return "failed";
    return result.value;
  }).pipe(Atom.withLabel(`web-project-clones-status:${environmentId}`)),
);

export const EMPTY_PROJECT_CLONE_STATUS_ATOM = Atom.make<ProjectClonesStatus>(EMPTY_CLONES).pipe(
  Atom.withLabel("web-project-clones-status:empty"),
);

export const unfinishedProjectClonesByEnvironmentAtom = Atom.family((idsKey: string) =>
  Atom.make((get): ReadonlyMap<EnvironmentId, ReadonlySet<ProjectId> | "loading" | "failed"> => {
    if (idsKey === "") return new Map();
    const map = new Map<EnvironmentId, ReadonlySet<ProjectId> | "loading" | "failed">();
    for (const rawId of idsKey.split("\n")) {
      if (rawId === "") continue;
      const environmentId = rawId as EnvironmentId;
      const status = get(environmentProjectCloneStatusAtom(environmentId));
      if (status === "loading" || status === "failed") {
        map.set(environmentId, status);
        continue;
      }
      const unfinished = new Set<ProjectId>();
      for (const clone of status) {
        if (clone.phase !== "done") unfinished.add(clone.projectId);
      }
      map.set(environmentId, unfinished);
    }
    return map;
  }).pipe(Atom.withLabel(`web-unfinished-project-clones:${idsKey}`)),
);

const projectCloneAtom = Atom.family((key: string) => {
  const ref = parseScopedProjectKey(key);
  return Atom.make((get): ProjectCloneSnapshot | null => {
    if (ref === null) return null;
    const clones = get(environmentProjectClonesAtom(ref.environmentId));
    return clones.find((clone) => clone.projectId === ref.projectId) ?? null;
  }).pipe(Atom.withLabel(`web-project-clone:${key}`));
});

export function useProjectClone(ref: ScopedProjectRef | null): ProjectCloneSnapshot | null {
  return useAtomValue(ref === null ? EMPTY_CLONE_ATOM : projectCloneAtom(scopedProjectKey(ref)));
}

export function useEnvironmentProjectClones(
  environmentId: EnvironmentId,
): ReadonlyArray<ProjectCloneSnapshot> {
  return useAtomValue(environmentProjectClonesAtom(environmentId));
}

const silencedCloneToasts = new Set<string>();
export const useProjectCloneToastHolds = create<ReadonlySet<string>>(() => new Set());

/** Defers toasts for a newly requested project until its start reply is handled. */
export function holdProjectCloneToasts(ref: ScopedProjectRef) {
  const key = scopedProjectKey(ref);
  useProjectCloneToastHolds.setState((held) => new Set(held).add(key), true);
  return () => {
    const held = new Set(useProjectCloneToastHolds.getState());
    held.delete(key);
    useProjectCloneToastHolds.setState(held, true);
  };
}

/**
 * Keeps a clone's progress out of toasts once the user is looking at its
 * project, whose composer shows the same progress. Failures still toast
 * whenever the project is not on screen.
 */
export function silenceProjectCloneToasts(ref: ScopedProjectRef) {
  silencedCloneToasts.add(scopedProjectKey(ref));
}

export function unsilenceProjectCloneToasts(ref: ScopedProjectRef) {
  silencedCloneToasts.delete(scopedProjectKey(ref));
}

export function isProjectCloneToastSilenced(ref: ScopedProjectRef): boolean {
  return silencedCloneToasts.has(scopedProjectKey(ref));
}
