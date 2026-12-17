import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import { createEnvironmentRpcCommand } from "../state/runtime.ts";

export function createPodCommands<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  return {
    status: createEnvironmentRpcCommand(runtime, {
      label: "pods:status",
      tag: WS_METHODS.mtalkPodsStatus,
    }),
    digest: createEnvironmentRpcCommand(runtime, {
      label: "pods:digest",
      tag: WS_METHODS.mtalkPodsDigest,
    }),
    organize: createEnvironmentRpcCommand(runtime, {
      label: "pods:organize",
      tag: WS_METHODS.mtalkPodsOrganize,
    }),
    recordOptOut: createEnvironmentRpcCommand(runtime, {
      label: "pods:record-opt-out",
      tag: WS_METHODS.mtalkPodsRecordOptOut,
    }),
  };
}
