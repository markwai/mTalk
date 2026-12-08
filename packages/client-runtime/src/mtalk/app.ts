import {
  MTALK_APP_PROJECT_ID,
  WS_METHODS,
  type EnvironmentId,
  type MtalkConfigChange,
  type MtalkConfigDiff,
  type MtalkPendingChange,
  type ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "../state/runtime.ts";

export function createMtalkAppEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "mtalk:app:changes",
    tag: WS_METHODS.mtalkConfigChanges,
  });
  const refreshChanges = (
    target: { readonly environmentId: EnvironmentId },
    registry: { readonly refresh: (atom: Atom.Atom<unknown>) => void },
  ) =>
    Effect.sync(() =>
      registry.refresh(changes({ environmentId: target.environmentId, input: {} })),
    );
  return {
    project: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:app:project",
      tag: WS_METHODS.mtalkAppProject,
    }),
    read: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:app:config-read",
      tag: WS_METHODS.mtalkConfigRead,
    }),
    changes,
    docsSearch: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:app:docs-search",
      tag: WS_METHODS.mtalkDocsSearch,
    }),
    revert: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:app:config-revert",
      tag: WS_METHODS.mtalkConfigRevert,
      onSettled: refreshChanges,
    }),
    confirm: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:app:config-confirm",
      tag: WS_METHODS.mtalkConfigConfirm,
      onSettled: refreshChanges,
    }),
  };
}

export function isMtalkAppProject(project: { readonly id: ProjectId }): boolean {
  return project.id === MTALK_APP_PROJECT_ID;
}

interface ThreadPresence {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null | undefined;
}

function mtalkAppHasOpenThread(
  environmentId: EnvironmentId,
  threads: ReadonlyArray<ThreadPresence>,
): boolean {
  return threads.some(
    (thread) =>
      thread.environmentId === environmentId &&
      thread.projectId === MTALK_APP_PROJECT_ID &&
      thread.archivedAt === null &&
      (thread.deletedAt ?? null) === null,
  );
}

const idleProjectsCache = new WeakMap<
  ReadonlyArray<unknown>,
  { readonly hidden: string; readonly projects: ReadonlyArray<unknown> }
>();

/**
 * Your mTalk App joins project lists only while it has an open thread on that machine (D7). The
 * result keeps its identity until the projects or the hidden machines change, so thread updates
 * do not rebuild project groups.
 */
export function withoutIdleMtalkAppProjects<
  P extends { readonly id: ProjectId; readonly environmentId: EnvironmentId },
>(projects: ReadonlyArray<P>, threads: ReadonlyArray<ThreadPresence>): ReadonlyArray<P> {
  const isIdle = (project: P) =>
    isMtalkAppProject(project) && !mtalkAppHasOpenThread(project.environmentId, threads);
  const hidden = projects
    .filter(isIdle)
    .map((project) => project.environmentId)
    .join("\n");
  if (!hidden) return projects;
  const cached = idleProjectsCache.get(projects);
  if (cached?.hidden === hidden) return cached.projects as ReadonlyArray<P>;
  const visible = projects.filter((project) => !isIdle(project));
  idleProjectsCache.set(projects, { hidden, projects: visible });
  return visible;
}

export function findMtalkAppProject<
  P extends { readonly id: ProjectId; readonly environmentId: EnvironmentId },
>(projects: ReadonlyArray<P>, environmentId: EnvironmentId | null): P | null {
  if (environmentId === null) return null;
  return (
    projects.find(
      (project) => project.environmentId === environmentId && isMtalkAppProject(project),
    ) ?? null
  );
}

export type MtalkConfigActorKind = "settings" | "cli" | "chat" | "agent";

export function mtalkConfigActorKind(actor: string): MtalkConfigActorKind {
  if (actor.startsWith("client:")) return "settings";
  if (actor.startsWith("cli:")) return "cli";
  if (actor === "outside-client") return "agent";
  return "chat";
}

const SUMMARY_LIMIT = 80;

/** One-line before or after value; `null` when the setting was unset on that side. */
export function summarizeMtalkConfigValue(value: unknown, exists: boolean): string | null {
  if (!exists) return null;
  const text = typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
  return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT - 1)}…` : text;
}

export function mtalkConfigDiffTarget(diff: MtalkConfigDiff): string {
  return diff.path ? `${diff.scope}.${diff.path}` : diff.scope;
}

export function canUndoMtalkConfigChange(change: MtalkConfigChange): boolean {
  return change.revertedAt === null;
}

/** The server drops expired changes from the list, so only the token gates Approve. */
export function canConfirmMtalkPendingChange(
  pending: MtalkPendingChange,
): pending is MtalkPendingChange & { readonly confirmationToken: string } {
  return pending.confirmationToken !== undefined;
}

/** `null` when there is nothing to report; otherwise the server's reason, or "" when it gave none. */
export function mtalkConfigCommandError(
  result: AtomCommandResult<unknown, unknown>,
): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const failure = squashAtomCommandFailure(result);
  return failure !== null &&
    typeof failure === "object" &&
    "message" in failure &&
    typeof failure.message === "string"
    ? failure.message
    : "";
}
