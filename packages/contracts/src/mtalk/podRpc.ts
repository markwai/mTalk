import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";
import { EnvironmentAuthorizationError } from "../auth.ts";
import { ThreadId } from "../baseSchemas.ts";
import {
  MTALK_POD_WS_METHODS as P,
  PodError,
  PodOrganizeInput,
  PodOrganizeResult,
  PodOrganizerStatus,
  PodRecordOptOutInput,
  PodThreadDigest,
} from "./pods.ts";

const error = Schema.Union([PodError, EnvironmentAuthorizationError]);

export const podRpcs = [
  Rpc.make(P.mtalkPodsStatus, {
    payload: Schema.Struct({}),
    success: PodOrganizerStatus,
    error,
  }),
  Rpc.make(P.mtalkPodsDigest, {
    payload: Schema.Struct({ threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(300)) }),
    success: Schema.Array(PodThreadDigest),
    error,
  }),
  Rpc.make(P.mtalkPodsOrganize, {
    payload: PodOrganizeInput,
    success: PodOrganizeResult,
    error,
  }),
  Rpc.make(P.mtalkPodsRecordOptOut, {
    payload: PodRecordOptOutInput,
    success: Schema.Void,
    error,
  }),
] as const;
