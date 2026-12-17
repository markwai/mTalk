import type {
  EnvironmentId,
  OrchestrationV2AppThread,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { isPodOrchestratorThread, visiblePodPrs } from "@t3tools/shared/mtalk/pods";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import type * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";

const MAX_CONTEXT_MEMBERS = 40;

function memberStatus(shell: OrchestrationV2ThreadShell): string {
  if (shell.settledAt != null) return "settled";
  if (shell.snoozedUntil != null) return "snoozed";
  if (shell.pendingRuntimeRequest !== null) return `waiting(${shell.pendingRuntimeRequest.kind})`;
  if (shell.activityRunStatus != null || shell.status === "running" || shell.status === "queued")
    return "working";
  if (shell.status === "failed") return "failed";
  if (shell.status === "interrupted") return "interrupted";
  return "idle";
}

function sanitizeContextField(value: string): string {
  return value
    .replaceAll("\r", " ")
    .replaceAll("\n", " ")
    .replaceAll("<", "‹")
    .replaceAll(">", "›")
    .replace(/\s+/g, " ")
    .trim();
}

function formatThreadLink(environmentId: EnvironmentId, threadId: string, title: string): string {
  const safeTitle = sanitizeContextField(title).replace(/[[\]]/g, (ch) => `\\${ch}`);
  return `[${safeTitle}](t3-thread://v2/${environmentId}/${threadId})`;
}

/**
 * Builds the live per-turn `<mtalk_pod_orchestrator>` instruction block for a Pod's top-level
 * orchestrator thread. Returns `""` for ordinary threads or dissolved orchestrators.
 */
export const buildPodOrchestratorTurnContext = Effect.fn("Pods.orchestratorTurnContext")(
  function* (input: {
    readonly thread: OrchestrationV2AppThread;
    readonly projectionStore: ProjectionStore.ProjectionStoreV2Shape;
  }) {
    if (!input.thread.group || !isPodOrchestratorThread(input.thread)) return "";

    const envService = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
    const environmentId = Option.isSome(envService)
      ? (yield* envService.value.getDescriptor).environmentId
      : null;

    const group = input.thread.group;
    const decodeSnapshot = yield* input.projectionStore
      .readShellSnapshot({ location: "active" })
      .pipe(Effect.orElseSucceed(() => null));
    if (!decodeSnapshot) return "";

    const snapshot = yield* decodeSnapshot.pipe(Effect.orElseSucceed(() => null));
    if (!snapshot) return "";

    const projectStoreOption = yield* Effect.serviceOption(ProjectStore.ProjectStoreV2);
    const projectList = Option.isSome(projectStoreOption)
      ? yield* projectStoreOption.value.list().pipe(Effect.orElseSucceed(() => []))
      : [];
    const projectById = new Map(projectList.map((p) => [p.projectId, p]));

    const members = snapshot.threads
      .filter(
        (shell) =>
          shell.id !== input.thread.id &&
          shell.archivedAt === null &&
          shell.group?.id === group.id &&
          !isPodOrchestratorThread(shell),
      )
      .toSorted((a, b) => Number(a.settledAt != null) - Number(b.settledAt != null))
      .slice(0, MAX_CONTEXT_MEMBERS);

    const lines = members.map((shell) => {
      const project = projectById.get(shell.projectId);
      const projectLabel = sanitizeContextField(project ? project.title : "No project");
      const prs = visiblePodPrs(shell.pullRequests ?? [])
        .map((pr) => `#${pr.number}(${sanitizeContextField(pr.snapshot?.state ?? "open")})`)
        .join(", ");
      const link = environmentId
        ? formatThreadLink(environmentId, shell.id, shell.title)
        : sanitizeContextField(shell.title);
      const parts = [
        `- ${link}`,
        `threadId=${shell.id}`,
        `status=${memberStatus(shell)}`,
        `project=${projectLabel}`,
        ...(shell.branch ? [`branch=${sanitizeContextField(shell.branch)}`] : []),
        ...(prs ? [`prs=${prs}`] : []),
      ];
      return parts.join(" | ");
    });

    const safeGroupName = sanitizeContextField(group.name);
    const memberBlock =
      lines.length > 0
        ? lines.join("\n")
        : "- (No local member threads in this Pod yet. Use `t3_thread_list` across linked environments if members live on another machine.)";

    return [
      `<mtalk_pod_orchestrator>`,
      `You are the top-level orchestrator for Pod "${safeGroupName}" (groupId: ${group.id}).`,
      ``,
      `## Local Pod members (${members.length})`,
      memberBlock,
      ``,
      `## Orchestrator guidance`,
      `- Read member threads with \`t3_thread_read\` before summarizing or acting on them.`,
      `- Send follow-ups or steer member threads with \`t3_thread_send\`; check status first before interrupting a busy thread.`,
      `- Start new parallel work with \`t3_thread_launch\` (threads you launch automatically join this Pod).`,
      `- Organize, settle, or group threads with \`t3_thread_organize\` and \`t3_thread_group\`.`,
      `- If this Pod spans linked Macs, check \`t3_environment_links\` and \`t3_thread_list\` with \`environmentId\`.`,
      `- Always cite member threads using their markdown \`link\` verbatim so the user can open them beside this chat.`,
      `</mtalk_pod_orchestrator>`,
    ].join("\n");
  },
);
