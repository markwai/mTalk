import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ProjectIconOverride } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { defaultProjectIcon } from "../lib/projectIcon";
import { scopedProjectKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";

type IconMember = Pick<EnvironmentProject, "environmentId" | "id" | "isScratch">;

export function projectIconScope<Member extends IconMember>(
  projects: readonly Member[],
  selectedIds: ReadonlySet<EnvironmentId> | null,
  connectedIds: ReadonlySet<EnvironmentId>,
) {
  const members = projects.filter(
    ({ environmentId }) => selectedIds === null || selectedIds.has(environmentId),
  );
  return {
    members,
    representative:
      members.find(({ environmentId }) => connectedIds.has(environmentId)) ?? members[0],
  };
}

export function canWriteProjectIcon(
  machine:
    | {
        readonly connection: { readonly phase: EnvironmentConnectionPhase };
        readonly serverConfig: object | null;
      }
    | null
    | undefined,
  permitted: boolean,
) {
  return machine?.connection.phase === "connected" && machine.serverConfig != null && permitted;
}

// A filter or route change can unmount the initiating row between two checkout writes.
export const pendingProjectIconsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
);

export function projectIconsPending(members: readonly IconMember[], pending: ReadonlySet<string>) {
  return members.some(({ environmentId, id }) => pending.has(scopedProjectKey(environmentId, id)));
}

export async function updateProjectIcons<Member extends IconMember>(
  members: readonly Member[],
  choice: ProjectIconOverride | null,
  writable: (member: Member) => boolean,
  write: (
    member: Member,
    input: { projectIcon: ProjectIconOverride | null; faviconPath: null },
  ) => Promise<string | null>,
) {
  const blocked = members.find((member) => !writable(member));
  if (blocked) return { member: blocked, completed: 0, error: null };
  const pending = appAtomRegistry.get(pendingProjectIconsAtom);
  if (projectIconsPending(members, pending)) return "pending";
  const keys = members.map(({ environmentId, id }) => scopedProjectKey(environmentId, id));
  appAtomRegistry.set(pendingProjectIconsAtom, new Set([...pending, ...keys]));
  try {
    for (const [completed, member] of members.entries()) {
      if (!writable(member)) return { member, completed, error: null };
      const error = await write(member, {
        projectIcon: choice ?? defaultProjectIcon(member),
        faviconPath: null,
      });
      if (error !== null) return { member, completed, error };
    }
    return null;
  } finally {
    appAtomRegistry.update(pendingProjectIconsAtom, (current) => {
      const next = new Set(current);
      for (const key of keys) next.delete(key);
      return next;
    });
  }
}
