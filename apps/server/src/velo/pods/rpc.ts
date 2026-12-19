import {
  WS_METHODS as W,
  PodError,
  type PodOrganizeInput,
  type PodRecordOptOutInput,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as PodOrganizer from "./PodOrganizer.ts";

export const handlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(PodOrganizer.PodOrganizer);
  const call = <A>(run: (s: PodOrganizer.PodOrganizer["Service"]) => Effect.Effect<A, PodError>) =>
    Option.isSome(service)
      ? run(service.value)
      : Effect.fail(new PodError({ stage: "unsupported" }));

  return {
    [W.veloPodsStatus]: () => call((s) => s.status()),
    [W.veloPodsDigest]: (input: { threadIds: readonly ThreadId[] }) =>
      call((s) => s.digest(input.threadIds)),
    [W.veloPodsOrganize]: (input: PodOrganizeInput) => call((s) => s.organize(input)),
    [W.veloPodsRecordOptOut]: (input: PodRecordOptOutInput) => call((s) => s.recordOptOut(input)),
  };
});
