import { deliverForward, forwardedMessageId, forwardPayload } from "./forwardDelivery.logic";
import { pendingProjectionRead, commands } from "./state";
import { useEffect, useRef } from "react";
import { CommandId, AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { orchestrationEnvironment } from "../../state/orchestration";
import { readThreadShell, useQuietThreadShells } from "../../state/entities";
import { useConnectedEnvironmentIds, useEnvironments } from "../../state/environments";
import { readEnvironmentScope } from "../../state/session";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useLocation } from "@tanstack/react-router";
import { useClientSettings } from "../../hooks/useSettings";
import { useWorkstreamDrafts } from "./actionState";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";

export function WorkstreamForwardDelivery() {
  const ids = useConnectedEnvironmentIds();
  const shells = useQuietThreadShells();
  const leadActivity = shells
    .filter((t) => t.source.tags?.some((tag) => tag.startsWith("ws-lead:")))
    .map(
      (t) =>
        `${t.environmentId}:${t.id}:${t.source.itemCount}:${t.latestRun?.runId}:${t.latestRun?.status}`,
    )
    .join("|");
  const environments = useEnvironments();
  const enabled = useClientSettings((s) => s.workstreamsEnabled);
  const showing = useLocation({ select: (s) => s.pathname.startsWith("/workstreams/") });
  const pending = useStableCallback(useAtomCommand(commands.forwards, { reportFailure: false }));
  const acknowledge = useStableCallback(
    useAtomCommand(commands.forwardAck, { reportFailure: false }),
  );
  const readProjection = useStableCallback(
    useAtomCommand(pendingProjectionRead, { reportFailure: false }),
  );
  const dispatch = useStableCallback(
    useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand, { reportFailure: false }),
  );
  const running = useRef(false);
  const lastActivity = useRef(leadActivity);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drain through the user's own authorized connections; stop idle polling outside a Workstream
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 2000;
    let activityChanged = lastActivity.current !== leadActivity;
    lastActivity.current = leadActivity;
    const drain = async () => {
      if (running.current) {
        if (!stopped) timer = setTimeout(() => void drain(), delay);
        return;
      }
      running.current = true;
      let hasPending = false;
      const deliver = async () => {
        for (const origin of ids) {
          if (!readEnvironmentScope(origin, AuthOrchestrationOperateScope)) continue;
          let after: number | undefined;
          while (true) {
            if (stopped) break;
            const result = await pending({ environmentId: origin, input: after ? { after } : {} });
            if (result._tag !== "Success" || !result.value.length) break;
            for (const forward of result.value) {
              if (forward.status && forward.status !== "pending") continue;
              const ack = async (reason?: string) => {
                if (!reason && forward.kind === "start" && forward.name) {
                  const ref = scopeThreadRef(forward.environmentId, forward.threadId);
                  const name = forward.name;
                  useWorkstreamDrafts.setState((s) => ({
                    tabs: {
                      ...s.tabs,
                      [name]: [
                        ...(s.tabs[name] ?? []).filter((t) => threadKey(t) !== threadKey(ref)),
                        ref,
                      ],
                    },
                    panel: { ...s.panel, [name]: threadKey(ref) },
                  }));
                }
                return acknowledge({
                  environmentId: origin,
                  input: { id: forward.id, ...(reason ? { reason } : {}) },
                });
              };
              const label =
                environments.presentationById.get(forward.environmentId)?.entry.target.label ??
                forward.environmentId;
              if (
                !ids.includes(forward.environmentId) ||
                !readEnvironmentScope(forward.environmentId, AuthOrchestrationOperateScope)
              ) {
                const result = await ack(`Can't reach ${label} from this device`);
                if (result._tag !== "Success") hasPending = true;
                continue;
              }
              const shell = readThreadShell(
                scopeThreadRef(forward.environmentId, forward.threadId),
              );
              const blocked = shell?.deletedAt
                ? "Thread was deleted"
                : shell?.archivedAt
                  ? "Thread was archived"
                  : shell?.settledAt
                    ? "Thread is settled"
                    : shell?.hasPendingApprovals
                      ? "Thread has an approval pending"
                      : shell?.hasPendingUserInput
                        ? "Thread has a question pending"
                        : !shell && forward.kind !== "start"
                          ? "Thread is unavailable"
                          : null;
              let sent = false;
              const delivery = await deliverForward(forward, {
                blocked,
                alreadyDelivered: async () => {
                  const projection = await readProjection({
                    environmentId: forward.environmentId,
                    input: { threadId: forward.threadId },
                  });
                  return (
                    projection._tag === "Success" &&
                    projection.value.messages.some((m) => m.id === forwardedMessageId(forward))
                  );
                },
                send: async () => {
                  if (forward.kind === "start") {
                    if (!forward.projectId || !forward.modelSelection || !forward.name) {
                      await ack("New thread is missing its project or model");
                      return false;
                    }
                    if (!shell) {
                      const created = await dispatch({
                        environmentId: forward.environmentId,
                        input: {
                          type: "thread.create",
                          commandId: CommandId.make(`ws:create:${forward.id}`),
                          threadId: forward.threadId,
                          projectId: forward.projectId,
                          title: forward.title || forward.name,
                          modelSelection: forward.modelSelection,
                          runtimeMode: "full-access",
                          interactionMode: "default",
                          branch: null,
                          worktreePath: null,
                          createdBy: "user",
                          creationSource: "web",
                        },
                      });
                      if (created._tag !== "Success") return false;
                    }
                    const tagged = await dispatch({
                      environmentId: forward.environmentId,
                      input: {
                        type: "thread.tag.set",
                        commandId: CommandId.make(`ws:member:${forward.id}:${forward.name}`),
                        threadId: forward.threadId,
                        tag: `ws:${forward.name}`,
                        tagged: true,
                      },
                    });
                    if (tagged._tag !== "Success") return false;
                  }
                  sent =
                    (
                      await dispatch({
                        environmentId: forward.environmentId,
                        input: forwardPayload(forward),
                      })
                    )._tag === "Success";
                  return sent;
                },
                acknowledge: ack,
              });
              if (delivery?._tag !== "Success") hasPending = true;
            }
            if (result.value.length < 100) break;
            after = result.value.at(-1)?.sequence;
          }
        }
      };
      await deliver().finally(() => {
        running.current = false;
        delay = hasPending || activityChanged ? 2000 : Math.min(delay * 2, 30_000);
        activityChanged = false;
        if (!stopped && (hasPending || (enabled && showing)))
          timer = setTimeout(() => void drain(), delay);
      });
    };
    void drain();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [
    ids,
    leadActivity,
    environments.presentationById,
    enabled,
    showing,
    pending,
    acknowledge,
    dispatch,
    readProjection,
  ]);
  return null;
}
