// oxlint-disable effecttsgo/global-date -- The overload retry window is checked on the local wall clock.
import {
  CommandId,
  DEFAULT_OVERLOAD_RETRY_WINDOW,
  MessageId,
  type OrchestrationV2Command,
  type OverloadRetryWindow,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import type * as ProjectionStore from "./ProjectionStore.ts";
import {
  overloadRetryJitterMs,
  overloadRetryWindowContains,
  scheduledOverloadRetryAt,
} from "./ProviderOverloadRecovery.ts";

export const MAX_OVERDUE_ARM_MS = 24 * 60 * 60 * 1000;

function recoveryRequestToken(requestId: string | undefined): string {
  if (requestId === undefined) return "legacy";
  let hash = 2166136261;
  for (const char of requestId) hash = Math.imul(hash ^ char.charCodeAt(0), 16777619);
  return (hash >>> 0).toString(16);
}

export function limitRecoveryCommand(
  thread: ProjectionStore.ProjectionLimitRecoveryCandidate,
  autoResume: boolean,
  nowMs: number,
  snooze = false,
  overloadAutoResume = false,
  overloadRetryWindow: OverloadRetryWindow = DEFAULT_OVERLOAD_RETRY_WINDOW,
): OrchestrationV2Command | null {
  const overload = thread.providerRecoveryKind === "provider_overload";
  const resetAt = overload ? thread.providerRecoveryAt : thread.usageLimitResetAt;
  if (
    thread.status !== "failed" ||
    (!overload && thread.lastErrorClass !== "usage_limit") ||
    !thread.latestRunId ||
    !resetAt ||
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    thread.pendingRuntimeRequest !== null
  )
    return null;
  const resetMs = Date.parse(resetAt);
  // An already-expired window reported with a fresh failure cannot start a retry loop.
  if (
    !Number.isFinite(resetMs) ||
    resetMs <= DateTime.toEpochMillis(thread.latestRunCompletedAt ?? thread.updatedAt)
  )
    return null;
  const recovery = thread.limitRecovery;
  const armedOverload =
    overload && recovery?.runId === thread.latestRunId && recovery.kind === "provider_overload";
  const disarmedBySetting = recovery?.requestId?.startsWith("limit-disarm:") === true;
  const staleOverload = recovery?.requestId?.startsWith("limit-stale:") === true;
  const scheduledResetAt =
    overload && recovery?.runId === thread.latestRunId && recovery.kind === "provider_overload"
      ? recovery.resetAt
      : resetAt;
  const scheduledResetMs = Date.parse(scheduledResetAt);
  if (overload && staleOverload) return null;
  if (overload && !armedOverload && nowMs - resetMs > MAX_OVERDUE_ARM_MS) return null;
  if (
    armedOverload &&
    (recovery.autoResume || disarmedBySetting) &&
    nowMs - scheduledResetMs > MAX_OVERDUE_ARM_MS
  ) {
    const identity = `${thread.id}:${thread.latestRunId}:${scheduledResetMs}`;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(
        `limit-stale:${identity}:${recoveryRequestToken(recovery.requestId)}`,
      ),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: recovery.resetAt,
        kind: "provider_overload",
        autoResume: false,
        snooze: false,
      },
    };
  }
  const effectiveResetAt =
    overload &&
    scheduledResetMs <= nowMs &&
    !overloadRetryWindowContains(new Date(nowMs), overloadRetryWindow)
      ? DateTime.formatIso(
          DateTime.makeUnsafe(
            scheduledOverloadRetryAt(
              nowMs,
              1,
              overloadRetryWindow,
              overloadRetryJitterMs(thread.latestRunId),
            ),
          ),
        )
      : scheduledResetAt;
  const effectiveResetMs = Date.parse(effectiveResetAt);
  const identity = `${thread.id}:${thread.latestRunId}:${effectiveResetMs}`;
  const recoveryKindMatches = overload
    ? recovery?.kind === "provider_overload"
    : recovery?.kind === undefined || recovery?.kind === "usage_limit";
  if (
    overload &&
    recovery?.runId === thread.latestRunId &&
    recovery.autoResume &&
    !overloadAutoResume
  ) {
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(
        `limit-disarm:${identity}:${recoveryRequestToken(recovery.requestId)}`,
      ),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: recovery.resetAt,
        kind: "provider_overload",
        autoResume: false,
        snooze: false,
      },
    };
  }
  if (
    overload &&
    recovery?.runId === thread.latestRunId &&
    recovery.kind === "provider_overload" &&
    !recovery.autoResume &&
    !disarmedBySetting
  )
    return null;
  if (
    recovery?.runId !== thread.latestRunId ||
    recovery.resetAt !== effectiveResetAt ||
    !recoveryKindMatches ||
    (overload && disarmedBySetting && recovery.autoResume === false && overloadAutoResume)
  ) {
    if (nowMs - effectiveResetMs > MAX_OVERDUE_ARM_MS) return null;
    if (overload ? !overloadAutoResume : !autoResume && (!snooze || effectiveResetMs <= nowMs))
      return null;
    return {
      type: "thread.metadata.update",
      commandId: CommandId.make(
        `limit-arm:${identity}:${recoveryRequestToken(recovery?.requestId)}`,
      ),
      threadId: thread.id,
      limitRecovery: {
        runId: thread.latestRunId,
        resetAt: effectiveResetAt,
        autoResume: overload ? overloadAutoResume : autoResume,
        ...(overload ? { kind: "provider_overload" as const } : {}),
        snooze: !overload && snooze && effectiveResetMs > nowMs,
      },
    };
  }
  if (
    !recovery.autoResume ||
    effectiveResetMs > nowMs ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  )
    return null;
  const deliveryIdentity = `${identity}:${recoveryRequestToken(recovery.requestId)}`;
  return {
    type: "message.dispatch",
    commandId: CommandId.make(`limit-resume:${deliveryIdentity}`),
    messageId: MessageId.make(`limit-resume:${deliveryIdentity}`),
    threadId: thread.id,
    usageLimitContinuationOfRunId: thread.latestRunId,
    ...(recovery.requestId === undefined
      ? {}
      : { usageLimitRecoveryRequestId: recovery.requestId }),
    text: "Continue where you left off.",
    attachments: [],
    dispatchMode: { type: "start_immediately" },
    createdBy: "agent",
    creationSource: "server",
  };
}
