// oxlint-disable-next-line effecttsgo/node-builtin-import -- Low-overhead polling check for trial commit/abort signal files.
import * as NodeFS from "node:fs";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  MTALK_OVERLAY_TRIAL_DIR_ENV,
  MTALK_OVERLAY_TRIAL_ID_ENV,
  overlayTrialSignalPath,
  writeJsonFileAtomic,
} from "@t3tools/shared/mtalk/overlay";

import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  ServiceLauncherClient,
  ServiceLauncherClientError,
} from "../../cloud/serviceLauncherClient.ts";

const COMMIT_POLL_INTERVAL = Duration.millis(100);
const COMMIT_WAIT_TIMEOUT_MS = 60_000;

/**
 * Wraps `ServiceLauncherClient` so desktop overlay trials hold `ServerActivation` and the
 * HTTP/command gate at `prepareTrial` until Electron durably commits the new generation.
 */
export function wrapServiceLauncherClient<E, R>(
  inner: Layer.Layer<ServiceLauncherClient, E, R>,
): Layer.Layer<ServiceLauncherClient, E, R> {
  return Layer.effect(
    ServiceLauncherClient,
    Effect.gen(function* () {
      const base = yield* ServiceLauncherClient;
      const env = yield* HostProcess.Environment;
      const trialDir = env[MTALK_OVERLAY_TRIAL_DIR_ENV]?.trim();
      const trialId = env[MTALK_OVERLAY_TRIAL_ID_ENV]?.trim();

      if (!trialDir || !trialId) {
        return base;
      }

      return ServiceLauncherClient.of({
        managed: base.managed,
        protocol: base.protocol,
        requestUpdate: base.requestUpdate,
        prepareTrial: Effect.fn("mtalk.overlayTrial.prepareTrial")(function* ({ baseDir }) {
          const preparedPath = overlayTrialSignalPath(trialDir, "prepared", trialId);
          const committedPath = overlayTrialSignalPath(trialDir, "committed", trialId);
          const abortedPath = overlayTrialSignalPath(trialDir, "aborted", trialId);

          const preparedAt = DateTime.formatIso(yield* DateTime.now);
          yield* Effect.tryPromise({
            try: () =>
              writeJsonFileAtomic(preparedPath, {
                trialId,
                baseDir,
                preparedAt,
              }),
            catch: (cause) => new ServiceLauncherClientError({ operation: "send", cause }),
          });

          const deadline = (yield* Clock.currentTimeMillis) + COMMIT_WAIT_TIMEOUT_MS;
          while ((yield* Clock.currentTimeMillis) < deadline) {
            if (NodeFS.existsSync(committedPath)) {
              return undefined;
            }
            if (NodeFS.existsSync(abortedPath)) {
              return yield* new ServiceLauncherClientError({ operation: "disconnect" });
            }
            yield* Effect.sleep(COMMIT_POLL_INTERVAL);
          }

          return yield* new ServiceLauncherClientError({ operation: "timeout" });
        }),
      });
    }),
  ).pipe(Layer.provide(inner));
}
