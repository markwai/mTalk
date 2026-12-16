import { assert, describe, it } from "@effect/vitest";
import { CommandId, RunId, ThreadId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import { limitRecoveryCommand } from "./UsageLimitRecoveryWorker.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-01T09:00:00.000Z"));
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    const queries = yield* Queue.unbounded<number>();
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const layer = UsageLimitRecoveryWorker.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Scheduler.layer,
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getLimitRecoveryCandidates: () =>
              Clock.currentTimeMillis.pipe(
                Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
                Effect.as([]),
              ),
            // One armed thread resets at 60s.
            getLimitRecoveryWakeAt: (now) =>
              Effect.succeed(
                DateTime.toEpochMillis(now) < startMs + 60_000 ? startMs + 60_000 : null,
              ),
          }),
          Layer.mock(ThreadManagement.ThreadManagementService)({}),
          Layer.mock(Orchestrator.OrchestratorV2)({
            streamDomainEvents: Stream.fromQueue(events),
          }),
          Layer.mock(ServerSettings.ServerSettingsService)({
            getSettings: Effect.succeed({
              autoResumeLimitedThreads: true,
              snoozeLimitedThreads: false,
            } as never),
            streamChanges: Stream.never,
          }),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);
      yield* Queue.offer(events, {
        type: "turn-item.updated",
        payload: { type: "assistant_message" },
      } as never);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(events, { type: "run.updated", payload: { status: "failed" } } as never);
      yield* TestClock.adjust("5 seconds");
      // A streaming item at 90s does not wake it; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(layer));
  }),
);

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

const failedOverloadThread = (
  resetAt: string,
  referenceNowMs = nowMs,
): ProjectionStore.ProjectionLimitRecoveryCandidate => {
  const failedAt = DateTime.makeUnsafe(referenceNowMs - HOUR_MS);
  return {
    id: ThreadId.make("thread:overload"),
    status: "failed",
    lastErrorClass: "provider_error",
    providerRecoveryAt: resetAt,
    providerRecoveryKind: "provider_overload",
    latestRunId: RunId.make("run:overload"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
};

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it("moves an overdue overload retry to the next allowed window", () => {
    const daytimeNowMs = Date.parse("2026-10-19T13:00:00");
    const thread = failedOverloadThread(
      DateTime.formatIso(DateTime.makeUnsafe(daytimeNowMs - 30 * 60_000)),
      daytimeNowMs,
    );
    const arm = limitRecoveryCommand(thread, false, daytimeNowMs, false, true, {
      start: "22:00",
      end: "07:00",
    });
    assert.equal(arm?.type, "thread.metadata.update");
    assert.isTrue(
      arm?.type === "thread.metadata.update" &&
        Date.parse(arm.limitRecovery!.resetAt) > daytimeNowMs,
    );
  });

  it("does not arm overload recovery from the usage-limit snooze setting", () => {
    const thread = failedOverloadThread(DateTime.formatIso(DateTime.makeUnsafe(nowMs + HOUR_MS)));
    assert.isNull(
      limitRecoveryCommand(thread, false, nowMs, true, false, {
        start: "22:00",
        end: "07:00",
      }),
    );
  });

  it("disarms an overload retry whose scheduled window is more than a day overdue", () => {
    const scheduledAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs - 25 * HOUR_MS));
    const thread = {
      ...failedOverloadThread(DateTime.formatIso(DateTime.makeUnsafe(nowMs - 2 * HOUR_MS))),
      latestRunCompletedAt: DateTime.makeUnsafe(nowMs - 3 * HOUR_MS),
      limitRecovery: {
        runId: RunId.make("run:overload"),
        resetAt: scheduledAt,
        kind: "provider_overload" as const,
        autoResume: true,
        requestId: CommandId.make("limit-arm:old"),
      },
    };
    const command = limitRecoveryCommand(thread, false, nowMs, false, true, {
      start: "22:00",
      end: "07:00",
    });
    assert.equal(command?.type, "thread.metadata.update");
    assert.isTrue(
      command?.type === "thread.metadata.update" && command.limitRecovery?.autoResume === false,
    );
    const cancelled = {
      ...thread,
      limitRecovery: {
        ...thread.limitRecovery,
        autoResume: false,
        requestId: CommandId.make("limit-stale:test"),
      },
    };
    assert.isNull(
      limitRecoveryCommand(cancelled, false, nowMs, false, true, {
        start: "22:00",
        end: "07:00",
      }),
    );
  });
});
