import { makeAsyncRotatingFileSink } from "@t3tools/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";
import * as ServerConfig from "../config.ts";

// These records are intended to be attached to bug reports. No free text or request data.
type Event = {
  readonly stage:
    | "github-token"
    | "discovery"
    | "directory"
    | "publication"
    | "policy"
    | "profile"
    | "membership"
    | "revocation"
    | "settings-read"
    | "settings-apply"
    | "settings-write"
    | "settings-local"
    | "settings-wake"
    | "settings-poke"
    | "feed-token"
    | "feed-request"
    | "mirror"
    | "search"
    | "usage";
  readonly result:
    | "ok"
    | "error"
    | "paused"
    | "stale"
    | "removed"
    | "retry"
    | "queued"
    | "unchanged"
    | "cached"
    | "skipped"
    | "timeout"
    | "rejected"
    | "redirect"
    | "fallback"
    | "joined";
  readonly pending?: number;
  readonly peers?: number;
  readonly failed?: number;
  readonly applied?: number;
  readonly requests?: number;
  readonly elapsedMs?: number;
  readonly status?: number;
  readonly attempt?: number;
};
type RecordEvent = (event: Event) => Effect.Effect<void>;
class FleetDiagnostics extends Context.Service<FleetDiagnostics, RecordEvent>()(
  "t3/mtalk/FleetDiagnostics",
) {}

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const discard: RecordEvent = () => Effect.void;
export const recorder = Effect.serviceOption(FleetDiagnostics).pipe(
  Effect.map(Option.getOrElse(() => discard)),
);

export const layer = Layer.effect(
  FleetDiagnostics,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const sink = yield* makeAsyncRotatingFileSink({
      filePath: path.join(config.logsDir, "fleet.ndjson"),
      maxBytes: 512 * 1024,
      maxFiles: 2,
    }).pipe(Effect.option);
    if (Option.isNone(sink)) return discard;
    const record: RecordEvent = Effect.fn("FleetDiagnostics.record")(function* ({
      stage,
      result,
      pending,
      peers,
      failed,
      applied,
      requests,
      elapsedMs,
      status,
      attempt,
    }: Event) {
      const time = DateTime.formatIso(yield* DateTime.now);
      const line = encode({
        time,
        stage,
        result,
        pending,
        peers,
        failed,
        applied,
        requests,
        elapsedMs,
        status,
        attempt,
      });
      yield* sink.value.write(line + "\n").pipe(Effect.ignore);
    });
    return record;
  }),
);
