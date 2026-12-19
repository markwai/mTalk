import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import { EnvironmentAuthorizationError } from "../auth.ts";
import { ThreadId } from "../baseSchemas.ts";
import {
  VELO_POD_WS_METHODS as P,
  PodError,
  PodOrganizeInput,
  PodOrganizeResult,
  PodOrganizerStatus,
  PodRecordOptOutInput,
  PodThreadDigest,
} from "./pods.ts";

const error = Schema.Union([PodError, EnvironmentAuthorizationError]);

export const podRpcs = [
  Rpc.make(P.veloPodsStatus, {
    payload: Schema.Struct({}),
    success: PodOrganizerStatus,
    error,
  }),
  Rpc.make(P.veloPodsDigest, {
    payload: Schema.Struct({ threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(300)) }),
    success: Schema.Array(PodThreadDigest),
    error,
  }),
  Rpc.make(P.veloPodsOrganize, {
    payload: PodOrganizeInput,
    success: PodOrganizeResult,
    error,
  }),
  Rpc.make(P.veloPodsRecordOptOut, {
    payload: PodRecordOptOutInput,
    success: Schema.Void,
    error,
  }),
] as const;
