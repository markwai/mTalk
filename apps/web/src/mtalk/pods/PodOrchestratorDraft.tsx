import { useAtomValue } from "@effect/atom-react";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pickPodOrchestratorEnvironment } from "@t3tools/client-runtime/mtalk/pods";
import { AuthOrchestrationOperateScope, ThreadId, type ThreadGroup } from "@t3tools/contracts";
import { findPodOrchestrator, podOrchestratorThreadId } from "@t3tools/shared/mtalk/pods";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { Loader2Icon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useScratchProject } from "../../hooks/useScratchProject";
import { randomUUID } from "../../lib/utils";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import { podGroupEnvironments } from "./PodOrchestratorStrip";

/**
 * Redirects `/pod/$groupId` into the Pod's real `ChatView` — either its live orchestrator thread
 * or a scratch-project group draft with a `pod-orch:` ID — so Pod Home always reuses Velo's
 * standard composer (attachments, voice clips, slash commands, model picker) with zero duplication.
 */
export function PodOrchestratorDraft({ groupId }: { readonly groupId: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const handleNewThread = useNewThreadHandler();
  const { openScratchProject } = useScratchProject();
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const connectedIds = useConnectedEnvironmentIds();
  const operableIds = useEnvironmentsWithScope(
    connectedIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();

  const existingOrchestrator = findPodOrchestrator(threads, groupId);
  const group: ThreadGroup | null =
    threads.find((t) => t.archivedAt === null && t.group?.id === groupId)?.group ?? null;

  const memberEnvIds = podGroupEnvironments(threads, groupId);
  const targetEnvId = pickPodOrchestratorEnvironment({
    memberEnvironmentIds: memberEnvIds,
    operableEnvironmentIds: operableIds,
    primaryEnvironmentId,
  });

  const existingEnvId = existingOrchestrator?.environmentId ?? null;
  const existingThreadId = existingOrchestrator?.id ?? null;
  const activeGroupId = group?.id ?? null;

  const [failedKey, setFailedKey] = useState<string | null>(null);
  const [retryAttempt, setRetryAttempt] = useState(0);
  const launchAttemptKey = `${activeGroupId ?? ""}:${targetEnvId ?? ""}:${retryAttempt}`;
  const failed = failedKey === launchAttemptKey;
  const groupRef = useRef(group);
  const openScratchRef = useRef(openScratchProject);
  const handleNewThreadRef = useRef(handleNewThread);
  const errorTitleRef = useRef(gt`Could not open Pod workspace`);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps latest callbacks/group object readable without restarting the launch effect on shell updates
  useEffect(() => {
    groupRef.current = group;
    openScratchRef.current = openScratchProject;
    handleNewThreadRef.current = handleNewThread;
    errorTitleRef.current = gt`Could not open Pod workspace`;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- routes `/pod/$groupId` into the Pod's live orchestrator or standard ChatView group draft
  useEffect(() => {
    if (existingEnvId && existingThreadId) {
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(existingEnvId, existingThreadId)),
        replace: true,
      });
      return;
    }
    if (!activeGroupId || !targetEnvId) return;
    let cancelled = false;

    void (async () => {
      try {
        const scratch = await openScratchRef.current(targetEnvId, errorTitleRef.current);
        if (cancelled) return;
        const latestGroup = groupRef.current;
        if (!scratch || !latestGroup) {
          setFailedKey(launchAttemptKey);
          return;
        }
        const opened = await handleNewThreadRef.current(scopeProjectRef(targetEnvId, scratch.id), {
          group: latestGroup,
          threadId: ThreadId.make(
            podOrchestratorThreadId(latestGroup.id, randomUUID().slice(0, 8)),
          ),
          replace: true,
        });
        if (cancelled) return;
        if (!opened) setFailedKey(launchAttemptKey);
      } catch {
        if (!cancelled) setFailedKey(launchAttemptKey);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [existingEnvId, existingThreadId, activeGroupId, targetEnvId, launchAttemptKey, navigate]);

  if (existingOrchestrator) return null;

  if (!group) {
    return (
      <SidebarInset className="h-dvh min-h-0 flex-1 flex-col">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="text-sm font-medium text-foreground">
            <T>Pod not found</T>
          </p>
          <p className="max-w-sm text-xs text-muted-foreground">
            <T>This Pod has no active threads right now.</T>
          </p>
          <Button variant="outline" size="sm" onClick={() => void navigate({ to: "/" })}>
            <T>Back to threads</T>
          </Button>
        </div>
      </SidebarInset>
    );
  }

  if (failed || !targetEnvId) {
    return (
      <SidebarInset className="h-dvh min-h-0 flex-1 flex-col">
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="text-sm font-medium text-foreground">{group.name}</p>
          <p className="max-w-sm text-xs text-muted-foreground">
            <T>Connect an operable machine to open this Pod.</T>
          </p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setRetryAttempt((attempt) => attempt + 1);
            }}
          >
            <T>Try again</T>
          </Button>
        </div>
      </SidebarInset>
    );
  }

  return (
    <SidebarInset className="h-dvh min-h-0 flex-1 flex-col">
      <div className="flex flex-1 items-center justify-center gap-2 text-xs text-muted-foreground">
        <Loader2Icon className="size-4 animate-spin" />
        <span>
          <T>Opening Pod…</T>
        </span>
      </div>
    </SidebarInset>
  );
}
