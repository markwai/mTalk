import { create } from "zustand";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts";
import { createWorkstreamCommands } from "@t3tools/client-runtime/mtalk/workstreamRpc";
import type {
  EnvironmentId,
  WorkstreamDigest,
  WorkstreamEvidence,
  WorkstreamStatus,
  WorkstreamBrief,
  WorkstreamGoalLine,
  WorkstreamSuggestion,
} from "@t3tools/contracts";
import { connectionAtomRuntime } from "../../connection/runtime";
export const commands = createWorkstreamCommands(connectionAtomRuntime);
export const useWorkstreamState = create<{
  gather: readonly import("@t3tools/contracts").ScopedThreadRef[] | null;
  evidence: readonly WorkstreamEvidence[];
  digests: readonly WorkstreamDigest[];
  accounts: readonly string[];
  organizer: EnvironmentId | null;
  status: WorkstreamStatus | null;
  machineStatuses: ReadonlyMap<EnvironmentId, WorkstreamStatus>;
  organizerStatus: WorkstreamStatus | null;
  goals: Record<string, string | null>;
  /** Thread goal lines from the organizer, and the thread keys already asked for. */
  goalLines: ReadonlyMap<string, WorkstreamGoalLine>;
  goalLinesRead: ReadonlySet<string>;
  /** Groupings the organizer proposes, and what they were written from; null until first read. */
  suggestions: readonly WorkstreamSuggestion[];
  suggestionsCovers: string | null;
  briefs: Record<string, WorkstreamBrief | null>;
  briefErrors: Record<string, boolean>;
  pendingTags: Record<
    string,
    { environmentId: EnvironmentId; threadId: import("@t3tools/contracts").ThreadId; name: string }
  >;
  digestMissing: ReadonlySet<string>;
  digestMachines: ReadonlyMap<EnvironmentId, "ready" | "failed">;
  briefAttempts: ReadonlyMap<string, number>;
  briefMissing: ReadonlyMap<string, EnvironmentId>;
  briefRechecks: ReadonlyMap<string, { remaining: number; nextAt: number; staleOnly?: boolean }>;
  now: number;
}>(() => ({
  gather: null,
  evidence: [],
  digests: [],
  accounts: [],
  organizer: null,
  status: null,
  machineStatuses: new Map(),
  organizerStatus: null,
  goals: Object.create(null),
  goalLines: new Map(),
  goalLinesRead: new Set(),
  suggestions: [],
  suggestionsCovers: null,
  briefs: Object.create(null),
  briefErrors: Object.create(null),
  pendingTags: Object.create(null),
  digestMissing: new Set(),
  digestMachines: new Map(),
  briefAttempts: new Map(),
  briefMissing: new Map(),
  briefRechecks: new Map(),
  now: Date.now(),
}));

export const pendingProjectionRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "workstreams:pending-projection",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});
