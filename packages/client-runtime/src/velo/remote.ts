import { WS_METHODS } from "@t3tools/contracts";
export { sortPublishedEndpoints } from "@t3tools/shared/velo/githubApp";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as Persistence from "../platform/persistence.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
} from "../state/runtime.ts";

export function createVeloRemoteEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | Persistence.EnvironmentCacheStore | R, E>,
) {
  return {
    tunnelStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:tunnel:status",
      tag: WS_METHODS.veloTunnelStatus,
    }),
    tunnelStatusCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:tunnel:status-command",
      tag: WS_METHODS.veloTunnelStatus,
    }),
    tunnelConfigure: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:tunnel:configure",
      tag: WS_METHODS.veloTunnelConfigure,
    }),
    tunnelDisconnect: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:tunnel:disconnect",
      tag: WS_METHODS.veloTunnelDisconnect,
    }),
    profileStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "mtalk:profile:status",
      tag: WS_METHODS.veloProfileStatus,
    }),
    profileStatusCommand: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:status-command",
      tag: WS_METHODS.veloProfileStatus,
    }),
    profileStartDeviceAuth: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:start-device-auth",
      tag: WS_METHODS.veloProfileStartDeviceAuth,
    }),
    profilePollDeviceAuth: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:poll-device-auth",
      tag: WS_METHODS.veloProfilePollDeviceAuth,
    }),
    profileConfigure: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:configure",
      tag: WS_METHODS.veloProfileConfigure,
    }),
    profileSyncNow: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:sync-now",
      tag: WS_METHODS.veloProfileSyncNow,
    }),
    profileSignOut: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:sign-out",
      tag: WS_METHODS.veloProfileSignOut,
    }),
    profileRemoveEnvironment: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:remove-environment",
      tag: WS_METHODS.veloProfileRemoveEnvironment,
    }),
    profileRejoinFleet: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:rejoin-fleet",
      tag: WS_METHODS.veloProfileRejoinFleet,
    }),
    profileMintRemotePairing: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:profile:mint-remote-pairing",
      tag: WS_METHODS.veloProfileMintRemotePairing,
    }),
    updateCheck: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:update:check",
      tag: WS_METHODS.veloUpdateCheck,
    }),
    updateApply: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:update:apply",
      tag: WS_METHODS.veloUpdateApply,
    }),
    updateLog: createEnvironmentRpcCommand(runtime, {
      label: "mtalk:update:log",
      tag: WS_METHODS.veloUpdateLog,
    }),
  };
}
