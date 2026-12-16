import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
  RunId,
  ServerProvider,
} from "@t3tools/contracts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { routineSpan } from "@t3tools/shared/observability";
import {
  fallbackTargetKey,
  isAutoFallbackEligibleThread,
  isRecentEnoughForAutoFallback,
  providerFallbackCommand,
} from "./ProviderFallback.ts";
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

// Events that can make a thread a candidate or change its command; streaming items cannot.
const affectsLimitRecovery = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-session.") ||
  (event.type === "turn-item.updated" && event.payload.type === "error");

const MAX_TRACKED_FALLBACK_RUNS = 512;

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
  const due = DueHint.make();
  const dispatchedFallbackRuns = new Set<string>();
  const rejectedFallbackTargets = new Map<string, Set<string>>();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsLimitRecovery(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));
  if (Option.isSome(providerRegistry)) {
    yield* forkParked(
      Stream.runForEach(providerRegistry.value.streamChanges, () => due.invalidate),
    );
  }

  const loadContinuationChain = Effect.fn("UsageLimitRecoveryWorker.loadContinuationChain")(
    function* (thread: ProjectionStore.ProjectionLimitRecoveryCandidate) {
      const chainRuns: Array<OrchestrationV2Run> = [];
      let nextRunId: RunId | undefined = thread.latestRunId ?? undefined;
      while (nextRunId !== undefined && chainRuns.length < 16) {
        const { runs } = yield* projections.getThreadRecords(thread.id, ["runs"], {
          runIds: [nextRunId],
        });
        const run = runs[0];
        if (run === undefined) break;
        chainRuns.push(run);
        nextRunId = run.providerFallbackOfRunId ?? run.usageLimitContinuationOfRunId;
      }
      return chainRuns;
    },
  );

  return Effect.fn("UsageLimitRecoveryWorker.sweep", { attributes: routineSpan })(function* () {
    const now = yield* DateTime.now;
    const nowMs = DateTime.toEpochMillis(now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const preferences = yield* settings.getSettings;
    const autoFallback =
      preferences.autoFallbackOverloadedThreads && Option.isSome(providerRegistry);
    const candidates = yield* projections.getLimitRecoveryCandidates({
      now,
      autoResume: preferences.autoResumeLimitedThreads,
      snooze: preferences.snoozeLimitedThreads,
      overloadAutoResume: preferences.autoRetryOverloadedThreads,
      overloadRetryWindow: preferences.overloadRetryWindow,
      autoFallback,
    });
    let providersSnapshot: ReadonlyArray<ServerProvider> | null = null;
    let acted = false;
    for (const thread of candidates) {
      if (thread.latestRunId !== null && dispatchedFallbackRuns.has(thread.latestRunId)) {
        // Fallback dispatch already succeeded for this run; skip arming/snoozing while it starts.
        continue;
      }
      if (
        autoFallback &&
        Option.isSome(providerRegistry) &&
        isAutoFallbackEligibleThread(thread) &&
        isRecentEnoughForAutoFallback(thread, nowMs) &&
        thread.latestRunId !== null
      ) {
        const chainRuns = yield* loadContinuationChain(thread).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.provider-fallback.chain-read-failed", {
              threadId: thread.id,
              cause,
            }).pipe(Effect.as([] as ReadonlyArray<OrchestrationV2Run>)),
          ),
        );
        const latestRun = chainRuns[0];
        if (latestRun !== undefined) {
          providersSnapshot ??= yield* providerRegistry.value.getProviders.pipe(
            Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<ServerProvider>)),
          );
          const excludedKeys = rejectedFallbackTargets.get(thread.latestRunId);
          const fallbackCommand = providerFallbackCommand({
            thread,
            latestRun,
            chainRuns,
            providers: providersSnapshot,
            ...(excludedKeys === undefined ? {} : { excludedKeys }),
            nowMs,
          });
          if (fallbackCommand !== null && fallbackCommand.type === "message.dispatch") {
            const targetKey =
              fallbackCommand.modelSelection === undefined
                ? null
                : fallbackTargetKey(
                    fallbackCommand.modelSelection.instanceId,
                    fallbackCommand.modelSelection.model,
                  );
            acted = true;
            const ok = yield* threads.dispatch(fallbackCommand).pipe(
              Effect.as(true),
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.provider-fallback.dispatch-failed", {
                  threadId: thread.id,
                  cause,
                }).pipe(Effect.as(false)),
              ),
            );
            if (ok) {
              if (dispatchedFallbackRuns.size >= MAX_TRACKED_FALLBACK_RUNS) {
                const oldest = dispatchedFallbackRuns.values().next().value;
                if (oldest !== undefined) dispatchedFallbackRuns.delete(oldest);
              }
              dispatchedFallbackRuns.add(thread.latestRunId);
              rejectedFallbackTargets.delete(thread.latestRunId);
              continue;
            }
            if (targetKey !== null) {
              if (rejectedFallbackTargets.size >= MAX_TRACKED_FALLBACK_RUNS) {
                const oldest = rejectedFallbackTargets.keys().next().value;
                if (oldest !== undefined) rejectedFallbackTargets.delete(oldest);
              }
              const rejected = rejectedFallbackTargets.get(thread.latestRunId) ?? new Set<string>();
              rejected.add(targetKey);
              rejectedFallbackTargets.set(thread.latestRunId, rejected);
            }
          }
        }
      }
      const command = limitRecoveryCommand(
        thread,
        preferences.autoResumeLimitedThreads,
        nowMs,
        preferences.snoozeLimitedThreads,
        preferences.autoRetryOverloadedThreads,
        preferences.overloadRetryWindow,
      );
      if (command === null) continue;
      acted = true;
      yield* Effect.gen(function* () {
        if (command.type === "thread.metadata.update" && command.limitRecovery != null) {
          yield* orchestrator.autoArmLimitRecovery({
            commandId: command.commandId,
            threadId: command.threadId,
            limitRecovery: command.limitRecovery,
            expectedRequestId: thread.limitRecovery?.requestId ?? null,
          });
        } else {
          yield* threads.dispatch(command);
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.limit-recovery.dispatch-failed", {
            threadId: thread.id,
            cause,
          }),
        ),
      );
    }
    // A sweep that acted, or failed to, re-checks on the next tick.
    if (acted) return;
    const wakeAt = yield* projections.getLimitRecoveryWakeAt(now);
    yield* due.record(readVersion, wakeAt ?? Infinity, nowMs);
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("usage-limit-recovery", sweep());
  }),
);
