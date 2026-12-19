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
      label: "velo:tunnel:status",
      tag: WS_METHODS.veloTunnelStatus,
    }),
    tunnelStatusCommand: createEnvironmentRpcCommand(runtime, {
      label: "velo:tunnel:status-command",
      tag: WS_METHODS.veloTunnelStatus,
    }),
    tunnelConfigure: createEnvironmentRpcCommand(runtime, {
      label: "velo:tunnel:configure",
      tag: WS_METHODS.veloTunnelConfigure,
    }),
    tunnelDisconnect: createEnvironmentRpcCommand(runtime, {
      label: "velo:tunnel:disconnect",
      tag: WS_METHODS.veloTunnelDisconnect,
    }),
    profileStatus: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "velo:profile:status",
      tag: WS_METHODS.veloProfileStatus,
    }),
    profileStatusCommand: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:status-command",
      tag: WS_METHODS.veloProfileStatus,
    }),
    profileStartDeviceAuth: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:start-device-auth",
      tag: WS_METHODS.veloProfileStartDeviceAuth,
    }),
    profilePollDeviceAuth: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:poll-device-auth",
      tag: WS_METHODS.veloProfilePollDeviceAuth,
    }),
    profileConfigure: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:configure",
      tag: WS_METHODS.veloProfileConfigure,
    }),
    profileSyncNow: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:sync-now",
      tag: WS_METHODS.veloProfileSyncNow,
    }),
    profileSignOut: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:sign-out",
      tag: WS_METHODS.veloProfileSignOut,
    }),
    profileRemoveEnvironment: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:remove-environment",
      tag: WS_METHODS.veloProfileRemoveEnvironment,
    }),
    profileRejoinFleet: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:rejoin-fleet",
      tag: WS_METHODS.veloProfileRejoinFleet,
    }),
    profileMintRemotePairing: createEnvironmentRpcCommand(runtime, {
      label: "velo:profile:mint-remote-pairing",
      tag: WS_METHODS.veloProfileMintRemotePairing,
    }),
    updateCheck: createEnvironmentRpcCommand(runtime, {
      label: "velo:update:check",
      tag: WS_METHODS.veloUpdateCheck,
    }),
    updateApply: createEnvironmentRpcCommand(runtime, {
      label: "velo:update:apply",
      tag: WS_METHODS.veloUpdateApply,
    }),
    updateLog: createEnvironmentRpcCommand(runtime, {
      label: "velo:update:log",
      tag: WS_METHODS.veloUpdateLog,
    }),
  };
}
