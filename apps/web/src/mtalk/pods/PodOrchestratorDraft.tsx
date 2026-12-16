import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { pickPodOrchestratorEnvironment } from "@t3tools/client-runtime/mtalk/pods";
import {
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ThreadId,
  type EnvironmentId,
  type ModelSelection,
  type ThreadGroup,
} from "@t3tools/contracts";
import {
  findPodOrchestrator,
  podOrchestratorCommandId,
  podOrchestratorThreadId,
} from "@t3tools/shared/mtalk/pods";
import { useNavigate } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ArrowUpIcon, LayersIcon, Loader2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { ThreadGroupIcon } from "../../components/ProjectFavicon";
import { Button } from "../../components/ui/button";
import { SidebarInset } from "../../components/ui/sidebar";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../../components/ui/select";
import { toastManager } from "../../components/ui/toast";
import { useScratchProject } from "../../hooks/useScratchProject";
import { randomUUID } from "../../lib/utils";
import {
  useConnectedEnvironmentIds,
  useEnvironmentProviders,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { environmentServerConfigsAtom } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { PodOrchestratorStrip, podGroupEnvironments } from "./PodOrchestratorStrip";

export function PodOrchestratorDraft({ groupId }: { readonly groupId: string }) {
  const gt = useGT();
  const navigate = useNavigate();
  const threads = useAtomValue(environmentThreadShells.quietThreadShellsAtom);
  const connectedIds = useConnectedEnvironmentIds();
  const operableIds = useEnvironmentsWithScope(
    connectedIds.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const environments = useEnvironments();
  const serverConfigs = useAtomValue(environmentServerConfigsAtom);
  const providersByEnv = useEnvironmentProviders();
  const { openScratchProject } = useScratchProject();
  const startTurn = useOrchestrationCommand(threadEnvironment.startTurn, { reportFailure: false });

  const existingOrchestrator = findPodOrchestrator(threads, groupId);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redirects lazy draft immediately once an orchestrator thread exists for this Pod
  useEffect(() => {
    if (!existingOrchestrator) return;
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(existingOrchestrator.environmentId, existingOrchestrator.id),
      ),
      replace: true,
    });
  }, [existingOrchestrator, navigate]);

  const group: ThreadGroup | null =
    threads.find((t) => t.archivedAt === null && t.group?.id === groupId)?.group ?? null;

  const memberEnvIds = podGroupEnvironments(threads, groupId);
  const defaultEnvId = pickPodOrchestratorEnvironment({
    memberEnvironmentIds: memberEnvIds,
    operableEnvironmentIds: operableIds,
    primaryEnvironmentId,
  });

  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const targetEnvId =
    selectedEnvId && operableIds.has(selectedEnvId) ? selectedEnvId : defaultEnvId;

  const targetSettings = targetEnvId
    ? (serverConfigs.get(targetEnvId)?.settings ?? DEFAULT_SERVER_SETTINGS)
    : DEFAULT_SERVER_SETTINGS;
  const targetProviders = targetEnvId ? (providersByEnv.get(targetEnvId) ?? []) : [];
  const modelChoices: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly selection: ModelSelection;
  }> = targetProviders.flatMap((provider) =>
    provider.enabled && provider.installed && provider.status !== "disabled"
      ? provider.models
          .filter((m) => !m.isLegacy)
          .map((m) => ({
            key: `${provider.instanceId}::${m.slug}`,
            label: `${m.name} · ${provider.displayName ?? provider.instanceId}`,
            selection: { instanceId: provider.instanceId, model: m.slug },
          }))
      : [],
  );

  const [chosenModelKey, setChosenModelKey] = useState<string | null>(null);
  const configuredDefault = targetSettings.defaultModelSelection;
  const activeSelection: ModelSelection | null =
    modelChoices.find((c) => c.key === chosenModelKey)?.selection ??
    (configuredDefault
      ? (modelChoices.find(
          (c) =>
            c.selection.instanceId === configuredDefault.instanceId &&
            c.selection.model === configuredDefault.model,
        )?.selection ?? configuredDefault)
      : null) ??
    modelChoices[0]?.selection ??
    null;

  const [prompt, setPrompt] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const operableConnected = connectedIds.filter((id) => operableIds.has(id));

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

  const handleSend = async () => {
    const text = prompt.trim();
    if (!text || submitting || !targetEnvId || !activeSelection) return;
    setSubmitting(true);
    try {
      const scratch = await openScratchProject(targetEnvId, gt`Could not start Pod orchestrator`);
      if (!scratch) {
        setSubmitting(false);
        return;
      }

      const baseId = podOrchestratorThreadId(group.id);
      const hasArchivedBase = threads.some(
        (t) => t.environmentId === targetEnvId && t.id === baseId && t.archivedAt !== null,
      );
      const threadId = ThreadId.make(
        hasArchivedBase ? `${baseId}:${randomUUID().slice(0, 8)}` : baseId,
      );
      const commandId = CommandId.make(
        hasArchivedBase
          ? `pod-orch:create:${group.id}:${randomUUID().slice(0, 8)}`
          : podOrchestratorCommandId(group.id),
      );
      const messageId = MessageId.make(randomUUID());

      const result = await startTurn({
        environmentId: targetEnvId,
        input: {
          commandId,
          threadId,
          creationSource: "web",
          runtimeMode: targetSettings.defaultRuntimeMode,
          interactionMode: "default",
          modelSelection: activeSelection,
          bootstrap: {
            createThread: {
              projectId: scratch.id,
              title: group.name,
              modelSelection: activeSelection,
              runtimeMode: targetSettings.defaultRuntimeMode,
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              createdAt: new Date().toISOString(),
              group,
            },
          },
          message: {
            messageId,
            role: "user",
            text,
            attachments: [],
          },
        },
      });

      if (result._tag !== "Success") {
        toastManager.add({
          type: "error",
          title: gt`Could not start Pod orchestrator`,
        });
        setSubmitting(false);
        return;
      }

      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(targetEnvId, threadId)),
        replace: true,
      });
    } catch {
      toastManager.add({
        type: "error",
        title: gt`Could not start Pod orchestrator`,
      });
      setSubmitting(false);
    }
  };

  return (
    <SidebarInset className="h-dvh min-h-0 flex-1 flex-col">
      <PodOrchestratorStrip group={group} />

      <div className="mx-auto flex w-full max-w-2xl flex-1 flex-col justify-center gap-6 px-6 py-10">
        <div className="space-y-2 text-center">
          <div className="mx-auto flex size-11 items-center justify-center rounded-xl bg-secondary text-foreground">
            {group.icon ? (
              <ThreadGroupIcon icon={group.icon} className="size-5" />
            ) : (
              <LayersIcon className="size-5" />
            )}
          </div>
          <h1 className="text-xl font-semibold tracking-tight text-foreground">{group.name}</h1>
          <p className="mx-auto max-w-md text-sm text-muted-foreground">
            <T>
              Top-level orchestrator for this Pod. Ask for status across member threads, steer
              existing work, or spin up new threads that join this Pod automatically.
            </T>
          </p>
        </div>

        <form
          className="rounded-2xl border border-border bg-card p-3 shadow-xs"
          onSubmit={(event) => {
            event.preventDefault();
            void handleSend();
          }}
        >
          <textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void handleSend();
              }
            }}
            rows={3}
            autoFocus
            placeholder={gt`Coordinate "${group.name}"…`}
            className="w-full resize-none bg-transparent px-1 py-1 text-sm text-foreground outline-none placeholder:text-muted-foreground"
          />

          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
            <div className="flex flex-wrap items-center gap-2">
              {modelChoices.length > 0 && activeSelection ? (
                <Select<string>
                  value={`${activeSelection.instanceId}::${activeSelection.model}`}
                  onValueChange={(value) => setChosenModelKey(value)}
                >
                  <SelectTrigger size="sm" className="h-7 max-w-60">
                    <SelectValue>
                      {modelChoices.find(
                        (c) =>
                          c.selection.instanceId === activeSelection.instanceId &&
                          c.selection.model === activeSelection.model,
                      )?.label ?? activeSelection.model}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {modelChoices.map((choice) => (
                      <SelectItem key={choice.key} value={choice.key}>
                        {choice.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}

              {operableConnected.length > 1 && targetEnvId ? (
                <Select<string>
                  value={targetEnvId}
                  onValueChange={(value) => setSelectedEnvId(value as EnvironmentId)}
                >
                  <SelectTrigger size="sm" className="h-7 max-w-44">
                    <SelectValue>
                      {environments.presentationById.get(targetEnvId)?.entry.target.label ??
                        targetEnvId}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {operableConnected.map((id) => (
                      <SelectItem key={id} value={id}>
                        {environments.presentationById.get(id)?.entry.target.label ?? id}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              ) : null}
            </div>

            <Button
              type="submit"
              size="sm"
              disabled={submitting || !prompt.trim() || !targetEnvId || !activeSelection}
            >
              {submitting ? (
                <Loader2Icon className="size-3.5 animate-spin" />
              ) : (
                <ArrowUpIcon className="size-3.5" />
              )}
              <span>{gt`Start Pod chat`}</span>
            </Button>
          </div>
        </form>
      </div>
    </SidebarInset>
  );
}
