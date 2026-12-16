import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { visibleThreadPullRequests } from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId, ScopedThreadRef, ThreadGroup } from "@t3tools/contracts";
import { isPodOrchestratorThread } from "@t3tools/shared/mtalk/pods";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { PlusIcon } from "lucide-react";

import { ThreadGroupIcon } from "../../components/ProjectFavicon";
import { PullRequestGlyph } from "../../components/pullRequest/pullRequestIcons";
import { SharedTooltipTrigger } from "../../components/ui/shared-tooltip";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useRightPanelStore } from "../../rightPanelStore";
import { useProjects } from "../../state/entities";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";

function memberDotClass(thread: EnvironmentThreadShell): string {
  if (thread.settledAt != null) return "bg-muted-foreground/50";
  if (thread.source.pendingRuntimeRequest !== null) return "bg-warning";
  if (thread.runtime?.status === "running" || thread.latestRun?.status === "queued")
    return "bg-info";
  if (thread.latestRun?.status === "failed" || thread.latestRun?.status === "interrupted")
    return "bg-destructive";
  return "bg-emerald-500/80";
}

export function PodOrchestratorStrip({
  group,
  orchestratorRef,
  onNewThread,
}: {
  readonly group: ThreadGroup;
  readonly orchestratorRef?: ScopedThreadRef | null;
  readonly onNewThread?: () => void;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const projects = useProjects();

  const members = threads
    .filter(
      (t) =>
        t.archivedAt === null &&
        t.group?.id === group.id &&
        !isPodOrchestratorThread(t) &&
        !(
          orchestratorRef &&
          t.environmentId === orchestratorRef.environmentId &&
          t.id === orchestratorRef.threadId
        ),
    )
    .toSorted(
      (a, b) =>
        Number(a.settledAt != null) - Number(b.settledAt != null) ||
        b.updatedAt.localeCompare(a.updatedAt),
    );

  const openMember = (
    member: EnvironmentThreadShell,
    event: React.MouseEvent<HTMLButtonElement>,
  ) => {
    const openInMain = event.metaKey || event.ctrlKey || event.button === 1 || !orchestratorRef;
    if (openInMain) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(member.environmentId, member.id)),
      });
      return;
    }
    const store = useRightPanelStore.getState();
    if (member.environmentId === orchestratorRef.environmentId) {
      store.openThread(orchestratorRef, member.id);
    } else {
      store.openLinkedThread(orchestratorRef, {
        viaEnvironmentId: orchestratorRef.environmentId,
        environmentId: member.environmentId,
        threadId: member.id,
        title: member.title,
        label: member.title,
      });
    }
  };

  const startNewInPod = () => {
    if (onNewThread) {
      onNewThread();
      return;
    }
    const primaryMember = members[0];
    const targetProject = primaryMember
      ? projects.find(
          (p) =>
            p.environmentId === primaryMember.environmentId && p.id === primaryMember.projectId,
        )
      : projects[0];
    if (!targetProject) return;
    void handleNewThread(scopeProjectRef(targetProject.environmentId, targetProject.id), { group });
  };

  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/60 bg-background/60 px-4 py-2 text-xs">
      <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
        {group.icon ? <ThreadGroupIcon icon={group.icon} className="size-3.5 shrink-0" /> : null}
        <span>{group.name}</span>
        <span className="rounded-full bg-secondary px-1.5 py-0.5 text-3xs font-medium text-muted-foreground">
          <T>Pod</T>
        </span>
      </span>

      <span className="mx-1 h-3.5 w-px bg-border/80" aria-hidden />

      {members.length === 0 ? (
        <span className="text-muted-foreground">
          <T>No member threads yet</T>
        </span>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-center gap-1">
        {members.map((member) => {
          const prs = visibleThreadPullRequests(member.pullRequests);
          return (
            <SharedTooltipTrigger
              key={`${member.environmentId}:${member.id}`}
              label={
                orchestratorRef ? gt`Open in right panel (Cmd-click for main view)` : member.title
              }
              render={
                <button
                  type="button"
                  onClick={(event) => openMember(member, event)}
                  className="inline-flex max-w-52 cursor-pointer items-center gap-1.5 rounded-md border border-border/70 bg-secondary/60 px-2 py-0.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                />
              }
            >
              <span
                aria-hidden
                className={`inline-block size-1.5 shrink-0 rounded-full ${memberDotClass(member)}`}
              />
              <span className="min-w-0 truncate">{member.title}</span>
              {prs.length > 0 ? (
                <span className="inline-flex shrink-0 items-center gap-0.5 text-3xs text-muted-foreground tabular-nums">
                  <PullRequestGlyph.pullRequest aria-hidden className="size-2.5" />#{prs[0]!.number}
                </span>
              ) : null}
            </SharedTooltipTrigger>
          );
        })}

        {projects.length > 0 ? (
          <button
            type="button"
            onClick={startNewInPod}
            className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/70 px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <PlusIcon className="size-3" />
            <T>New thread</T>
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function podGroupEnvironments(
  threads: ReadonlyArray<EnvironmentThreadShell>,
  groupId: string,
): ReadonlyArray<EnvironmentId> {
  return threads
    .filter((t) => t.archivedAt === null && t.group?.id === groupId && !isPodOrchestratorThread(t))
    .map((t) => t.environmentId);
}
