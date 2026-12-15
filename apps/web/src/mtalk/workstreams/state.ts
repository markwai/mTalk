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
  WorkstreamBuildPlan,
  WorkstreamGoalLine,
  WorkstreamSuggestion,
} from "@t3tools/contracts";
import { connectionAtomRuntime } from "../../connection/runtime";
export const commands = createWorkstreamCommands(connectionAtomRuntime);
export type BuildDraft = {
  readonly plan: WorkstreamBuildPlan;
  readonly name: string;
  /** Where new threads start: a machine and one of its projects. */
  readonly projectKey: string;
  /** What the owner left ticked: thread keys to gather and indexes of threads to start. */
  readonly gather: ReadonlySet<string>;
  readonly start: ReadonlySet<number>;
  /** One id per new thread, so trying again never starts the same thread twice. */
  readonly sendIds: readonly string[];
  /**
   * Past "planned", Create has run: threads may already have moved or started under this name, so
   * the plan is frozen until it finishes or the owner discards it. `refusal` is why a new thread
   * was turned down, when the machine said.
   */
  readonly state: "planned" | "creating" | "failed";
  readonly refusal: string;
};
export const useWorkstreamState = create<{
  gather: readonly import("@t3tools/contracts").ScopedThreadRef[] | null;
  evidence: readonly WorkstreamEvidence[];
  digests: readonly WorkstreamDigest[];
  accounts: readonly string[];
  organizer: EnvironmentId | null;
  statusRevision: number;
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
  /** The plan on the Goals page; kept here so leaving the page does not lose its send ids. */
  buildDraft: BuildDraft | null;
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
  statusRevision: 0,
  status: null,
  machineStatuses: new Map(),
  organizerStatus: null,
  goals: Object.create(null),
  goalLines: new Map(),
  goalLinesRead: new Set(),
  suggestions: [],
  suggestionsCovers: null,
  buildDraft: null,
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

export function refreshWorkstreamStatus() {
  useWorkstreamState.setState((s) => ({ statusRevision: s.statusRevision + 1 }));
}
export const pendingProjectionRead = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "workstreams:pending-projection",
  tag: ORCHESTRATION_V2_WS_METHODS.getThreadProjection,
});
