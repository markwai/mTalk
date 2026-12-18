import {
  VELO_APP_PROJECT_ID,
  VELO_CONFIG_CHANGES_MAX_LIMIT,
  WS_METHODS,
  type EnvironmentId,
  type VeloConfigChange,
  type VeloConfigDiff,
  type VeloPendingChange,
  type ProjectId,
} from "@t3tools/contracts";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { AtomRegistry, Atom, type AsyncResult } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  type AtomCommandResult,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "../state/runtime.ts";

/** Recent changes lists the latest 50 changes, then every retained one up to 200 on request. */
export function veloConfigChangesInput(all: boolean): { readonly limit?: number } {
  return all ? { limit: VELO_CONFIG_CHANGES_MAX_LIMIT } : {};
}

/**
 * After Undo or Approve, refetches the change lists on screen. A success marks the row as acted on
 * and waits for the refetch, so its button never returns for a change already made, even when the
 * refetch times out. A failure settles at once; its refetch runs in the background.
 */
export function settleVeloConfigAction<A, E>(options: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly lists: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<A, E>>>;
  readonly acted: Atom.Writable<ReadonlySet<string>>;
  readonly id: string;
  readonly exit: Exit.Exit<unknown, unknown>;
  readonly timeout?: Duration.Input;
}): Effect.Effect<void> {
  const { registry } = options;
  return Effect.suspend(() => {
    const lists = options.lists.filter((list) => {
      const node = registry.getNodes().get(list);
      return node !== undefined && !node.canBeRemoved;
    });
    for (const list of lists) registry.refresh(list);
    if (Exit.isFailure(options.exit)) return Effect.void;
    registry.update(options.acted, (ids) => new Set(ids).add(options.id));
    return Effect.forEach(
      lists,
      (list) =>
        AtomRegistry.getResult(registry, list, { suspendOnWaiting: true }).pipe(Effect.ignore),
      { concurrency: "unbounded", discard: true },
    ).pipe(Effect.timeoutOption(options.timeout ?? "15 seconds"), Effect.asVoid);
  });
}

export function createVeloAppEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const changes = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "mtalk:app:changes",
    tag: WS_METHODS.veloConfigChanges,
    // Another device or a running thread may have changed settings since: refetch on every visit.
    staleTimeMs: 0,
  });
  /** Changes and pending ids this client undid or approved, until its lists catch up. */
  const acted = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(Atom.keepAlive),
  );
  const settle =
    <I>(idOf: (input: I) => string) =>
    (
      target: { readonly environmentId: EnvironmentId; readonly input: I },
      registry: AtomRegistry.AtomRegistry,
      exit: Exit.Exit<unknown, unknown>,
    ) =>
      settleVeloConfigAction({
        registry,
        lists: [false, true].map((all) =>
          changes({ environmentId: target.environmentId, input: veloConfigChangesInput(all) }),
        ),
        acted: acted(target.environmentId),
        id: idOf(target.input),
        exit,
      });
  return {
    project: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:app:project",
      tag: WS_METHODS.veloAppProject,
    }),
    read: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:app:config-read",
      tag: WS_METHODS.veloConfigRead,
    }),
    changes,
    acted,
    docsSearch: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:app:docs-search",
      tag: WS_METHODS.veloDocsSearch,
    }),
    revert: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:app:config-revert",
      tag: WS_METHODS.veloConfigRevert,
      onSettled: settle((input: { readonly changeId: string }) => input.changeId),
    }),
    confirm: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:app:config-confirm",
      tag: WS_METHODS.veloConfigConfirm,
      onSettled: settle((input: { readonly pendingId: string }) => input.pendingId),
    }),
  };
}

export function isVeloAppProject(project: { readonly id: ProjectId }): boolean {
  return project.id === VELO_APP_PROJECT_ID;
}

interface ThreadPresence {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null | undefined;
}

function veloAppHasOpenThread(
  environmentId: EnvironmentId,
  threads: ReadonlyArray<ThreadPresence>,
): boolean {
  return threads.some(
    (thread) =>
      thread.environmentId === environmentId &&
      thread.projectId === VELO_APP_PROJECT_ID &&
      thread.archivedAt === null &&
      (thread.deletedAt ?? null) === null,
  );
}

const idleProjectsCache = new WeakMap<
  ReadonlyArray<unknown>,
  { readonly hidden: string; readonly projects: ReadonlyArray<unknown> }
>();

/**
 * Your Velo App joins project lists only while it has an open thread on that machine (D7). The
 * result keeps its identity until the projects or the hidden machines change, so thread updates
 * do not rebuild project groups.
 */
export function withoutIdleVeloAppProjects<
  P extends { readonly id: ProjectId; readonly environmentId: EnvironmentId },
>(projects: ReadonlyArray<P>, threads: ReadonlyArray<ThreadPresence>): ReadonlyArray<P> {
  const isIdle = (project: P) =>
    isVeloAppProject(project) && !veloAppHasOpenThread(project.environmentId, threads);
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

export function findVeloAppProject<
  P extends { readonly id: ProjectId; readonly environmentId: EnvironmentId },
>(projects: ReadonlyArray<P>, environmentId: EnvironmentId | null): P | null {
  if (environmentId === null) return null;
  return (
    projects.find(
      (project) => project.environmentId === environmentId && isVeloAppProject(project),
    ) ?? null
  );
}

/** `thread` is any agent thread: Settings chats and ordinary threads both reach the config tools (D8). */
export type VeloConfigActorKind = "settings" | "cli" | "thread" | "agent";

export function veloConfigActorKind(actor: string): VeloConfigActorKind {
  if (actor.startsWith("client:")) return "settings";
  if (actor.startsWith("cli:")) return "cli";
  if (actor === "outside-client") return "agent";
  return "thread";
}

const SUMMARY_LIMIT = 80;

function compactVeloConfigValue(value: unknown): string {
  return typeof value === "string" ? value : (JSON.stringify(value) ?? "null");
}

/** One-line before or after value; `null` when the setting was unset on that side. */
export function summarizeVeloConfigValue(value: unknown, exists: boolean): string | null {
  if (!exists) return null;
  const text = compactVeloConfigValue(value);
  return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT - 1)}…` : text;
}

/**
 * The whole before or after value, pretty-printed, for review before Approve or Undo. The server
 * already redacted secrets in the diff; `null` when the setting was unset on that side.
 */
export function formatVeloConfigFullValue(value: unknown, exists: boolean): string | null {
  if (!exists) return null;
  return typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "null");
}

/** Whether a one-line summary cut either side short, so the row should offer the full values. */
export function isVeloConfigDiffTruncated(diff: VeloConfigDiff): boolean {
  return [
    [diff.before, diff.beforeExists],
    [diff.after, diff.afterExists],
  ].some(
    ([value, exists]) => exists === true && compactVeloConfigValue(value).length > SUMMARY_LIMIT,
  );
}

/** Approving a pending change, or undoing a tier-2 or tier-3 one, can run code: review it first. */
export function veloConfigUndoNeedsReview(change: VeloConfigChange): boolean {
  return change.tier !== "tier1";
}

export function veloConfigDiffTarget(diff: VeloConfigDiff): string {
  return diff.path ? `${diff.scope}.${diff.path}` : diff.scope;
}

export function canUndoVeloConfigChange(change: VeloConfigChange): boolean {
  return change.revertedAt === null;
}

/** The server drops expired changes from the list, so only the token gates Approve. */
export function canConfirmVeloPendingChange(
  pending: VeloPendingChange,
): pending is VeloPendingChange & { readonly confirmationToken: string } {
  return pending.confirmationToken !== undefined;
}

/** `null` when there is nothing to report; otherwise the server's reason, or "" when it gave none. */
export function veloConfigCommandError(result: AtomCommandResult<unknown, unknown>): string | null {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const failure = squashAtomCommandFailure(result);
  return failure !== null &&
    typeof failure === "object" &&
    "message" in failure &&
    typeof failure.message === "string"
    ? failure.message
    : "";
}
