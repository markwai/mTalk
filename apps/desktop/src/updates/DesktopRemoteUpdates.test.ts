import { assert, describe, it } from "@effect/vitest";
import type {
  DesktopTelemetryRequestDesktopUpdate,
  DesktopTelemetryCommitDesktopUpdate,
  DesktopTelemetryCancelDesktopUpdate,
  DesktopUpdateStatusReport,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopTelemetryPublisher from "../telemetry/DesktopTelemetryPublisher.ts";
import * as DesktopRemoteUpdates from "./DesktopRemoteUpdates.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import { makeHarness } from "./updatesTestHarness.ts";

const request = (requestId: string): DesktopTelemetryRequestDesktopUpdate => ({
  version: 1,
  type: "requestDesktopUpdate",
  requestId,
});

function runRemoteUpdatesTest(
  harness: ReturnType<typeof makeHarness>,
  body: (context: {
    readonly reports: DesktopUpdateStatusReport[];
    readonly takeTerminalReport: Effect.Effect<DesktopUpdateStatusReport>;
    readonly requests: Queue.Queue<DesktopTelemetryRequestDesktopUpdate>;
    readonly commits: Queue.Queue<DesktopTelemetryCommitDesktopUpdate>;
    readonly cancellations: Queue.Queue<DesktopTelemetryCancelDesktopUpdate>;
  }) => Effect.Effect<void, never, DesktopUpdates.DesktopUpdates | DesktopState.DesktopState>,
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<DesktopTelemetryRequestDesktopUpdate>();
      const commits = yield* Queue.unbounded<DesktopTelemetryCommitDesktopUpdate>();
      const cancellations = yield* Queue.unbounded<DesktopTelemetryCancelDesktopUpdate>();
      const reports: DesktopUpdateStatusReport[] = [];
      const terminals = yield* Queue.unbounded<DesktopUpdateStatusReport>();
      const publisher = DesktopTelemetryPublisher.DesktopTelemetryPublisher.of({
        latest: Effect.succeedNone,
        changes: Stream.empty,
        encoded: Stream.empty,
        handleControlForSource: () => Effect.void,
        removeControlSource: () => Effect.void,
        publishUpdateReport: (report) =>
          Effect.sync(() => {
            reports.push(report);
          }).pipe(
            Effect.andThen(
              report.outcome === undefined ? Effect.void : Queue.offer(terminals, report),
            ),
            Effect.asVoid,
          ),
        updateRequests: Stream.fromQueue(requests),
        updateCommits: Stream.fromQueue(commits),
        updateCancellations: Stream.fromQueue(cancellations),
      });

      const updates = yield* DesktopUpdates.DesktopUpdates;
      yield* updates.configure;
      yield* DesktopRemoteUpdates.listen.pipe(
        Effect.provideService(DesktopTelemetryPublisher.DesktopTelemetryPublisher, publisher),
      );
      yield* body({
        reports,
        takeTerminalReport: Queue.take(terminals),
        requests,
        commits,
        cancellations,
      });
    }),
  ).pipe(Effect.provide(Layer.merge(TestClock.layer(), harness.layer)));
}

describe("DesktopRemoteUpdates", () => {
  it.effect(
    "refuses remote preparation and installation while upstream auto-updates are disabled",
    () => {
      const harness = makeHarness();
      return runRemoteUpdatesTest(harness, ({ takeTerminalReport, requests, commits }) =>
        Effect.gen(function* () {
          yield* Queue.offer(requests, request("req-disabled"));
          const preparation = yield* takeTerminalReport;
          assert.equal(preparation.outcome, "failed");
          assert.equal(preparation.requestId, "req-disabled");
          assert.equal(preparation.reason, "Auto-updates are disabled in mTalk.");
          assert.deepInclude(preparation.state, { enabled: false, status: "disabled" });
          yield* Queue.offer(commits, {
            version: 1,
            type: "commitDesktopUpdate",
            requestId: "req-disabled",
          });
          const commit = yield* takeTerminalReport;
          assert.equal(commit.outcome, "failed");
          assert.equal(harness.checkCount(), 0);
          assert.equal(harness.downloadCount(), 0);
          assert.equal(harness.quitAndInstalls(), 0);
        }),
      );
    },
  );
});
