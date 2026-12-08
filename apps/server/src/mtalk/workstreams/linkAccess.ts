import { OrchestratorMcpFailure, ThreadId, type EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { assertTargetWithinLimits } from "../../mcp/threadAccess.ts";

export const assertWorkstreamLink = Effect.fn("Workstreams.assertLink")(function* (
  target: EnvironmentId,
) {
  const available = yield* Effect.serviceOption(PeerLinks.PeerLinks);
  const denied = () =>
    new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "An approved full-access link is required for this machine.",
    });
  if (Option.isNone(available) || !(yield* available.value.enabled)) return yield* denied();
  // Resolve checks the peer's current credential, including revocation there.
  const resolved = yield* available.value.resolve(target).pipe(Effect.mapError(denied));
  if (
    DateTime.toEpochMillis(resolved.link.expiresAt) <= DateTime.toEpochMillis(yield* DateTime.now)
  )
    return yield* denied();
  if (resolved.link.access === "read-only") return yield* denied();
  yield* assertTargetWithinLimits(
    { runtimeMode: resolved.link.access, interactionMode: "default" },
    {
      id: ThreadId.make("workstream-target"),
      runtimeMode: "full-access",
      interactionMode: "default",
    },
  );
});
