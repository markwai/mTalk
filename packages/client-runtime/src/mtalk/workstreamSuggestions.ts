import type {
  EnvironmentId,
  WorkstreamDigest,
  WorkstreamGoalLine,
  WorkstreamSuggestion,
  WorkstreamSuggestionsInput,
  WorkstreamSuggestionsResult,
  WorkstreamThread,
} from "@t3tools/contracts";
import { briefDigestsReady } from "./workstreamEngine.ts";
import { goalLinePlan, suggestible, suggestionPlan, type Workstream } from "./workstreams.ts";

export const READ_SUGGESTIONS_INPUT: WorkstreamSuggestionsInput = {
  resolve: [],
  covers: "",
  threads: [],
  existing: [],
};

/**
 * What to ask the organizer about suggestions now, or null to ask nothing. The first request reads
 * what is stored. A rewrite waits until every reachable ungrouped thread has its goal line, so one
 * model run sees them all, and is not repeated for the same threads inside the organizer's floor.
 */
export function suggestionRequest(input: {
  readonly covers: string | null;
  readonly organizerReady: boolean;
  readonly connected: readonly EnvironmentId[];
  readonly ungrouped: readonly WorkstreamThread[];
  readonly threads: readonly WorkstreamThread[];
  readonly workstreams: readonly Workstream[];
  readonly workstreamGoals: Readonly<Record<string, string | null | undefined>>;
  readonly digests: readonly WorkstreamDigest[];
  readonly digestMissing: ReadonlySet<string>;
  readonly digestMachines: ReadonlyMap<EnvironmentId, "ready" | "failed">;
  readonly goalLines: ReadonlyMap<string, WorkstreamGoalLine>;
  readonly goalLinesRead: ReadonlySet<string>;
  readonly goalAttempts: ReadonlyMap<string, { readonly covers: string; readonly at: number }>;
  readonly attempt: { readonly covers: string; readonly at: number } | null;
  readonly now: number;
}): WorkstreamSuggestionsInput | null {
  if (input.covers === null) return READ_SUGGESTIONS_INPUT;
  const plan = suggestionPlan(input);
  if (plan.covers === input.covers || !input.organizerReady) return null;
  if (input.attempt?.covers === plan.covers && input.now - input.attempt.at < 600_000) return null;
  // A machine that is offline cannot hold the others' suggestions back.
  if (!briefDigestsReady(input.ungrouped.filter(suggestible), input, input.connected)) return null;
  const lines = goalLinePlan({
    threads: input.threads,
    digests: input.digests,
    lines: input.goalLines,
    read: input.goalLinesRead,
    attempts: input.goalAttempts,
    now: input.now,
  });
  return lines.read.length || lines.label.length ? null : { resolve: [], ...plan };
}

export type SuggestionStore = {
  readonly getState: () => {
    readonly organizer: EnvironmentId | null;
    readonly suggestions: readonly WorkstreamSuggestion[];
  };
  readonly setState: (
    update: (state: { readonly suggestions: readonly WorkstreamSuggestion[] }) => {
      readonly suggestions: readonly WorkstreamSuggestion[];
      readonly suggestionsCovers?: string;
    },
  ) => void;
};

export type ResolveSuggestionResult =
  | { readonly _tag: "Success"; readonly value: WorkstreamSuggestionsResult }
  | { readonly _tag: "Failure" };

/**
 * Rows answered while any answer is still on its way. Replies can arrive in either order, and each
 * lists what the organizer held when it was written, so none of them may show these rows again.
 */
const settling = new Set<string>();
let inFlight = 0;
let answers = 0;

/** Marks when a background request for suggestions was sent, for `receivedSuggestions`. */
export const answersSent = () => answers;

/**
 * What a background reply may put on screen. It was written from what the organizer held when it
 * was asked, so it is dropped if the owner has answered a suggestion since; the next request reads
 * the organizer again.
 */
export const receivedSuggestions = (
  askedAt: number,
  suggestions: readonly WorkstreamSuggestion[],
) => (askedAt === answers ? suggestions.filter((g) => !settling.has(g.id)) : null);

/**
 * Records the owner's answer to a suggestion: accepted as `name`, or dismissed without one. The
 * row leaves at once and comes back if the organizer did not record the answer.
 */
export async function settleSuggestion(
  shown: Pick<WorkstreamSuggestion, "id" | "name"> & {
    readonly threads: readonly Pick<WorkstreamThread, "environmentId" | "threadId">[];
  },
  name: string | undefined,
  store: SuggestionStore,
  resolve: (request: {
    environmentId: EnvironmentId;
    input: WorkstreamSuggestionsInput;
  }) => Promise<ResolveSuggestionResult>,
) {
  const { organizer, suggestions } = store.getState();
  if (!organizer) return;
  const mine = suggestions.find((g) => g.id === shown.id);
  settling.add(shown.id);
  inFlight += 1;
  answers += 1;
  store.setState((s) => ({ suggestions: s.suggestions.filter((g) => g.id !== shown.id) }));
  const result = await resolve({
    environmentId: organizer,
    input: {
      ...READ_SUGGESTIONS_INPUT,
      resolve: [
        {
          id: shown.id,
          suggested: shown.name,
          threads: shown.threads.map((t) => ({
            environmentId: t.environmentId,
            threadId: t.threadId,
          })),
          ...(name ? { name } : {}),
        },
      ],
    },
  }).catch((): ResolveSuggestionResult => ({ _tag: "Failure" }));
  inFlight -= 1;
  if (result._tag === "Failure") settling.delete(shown.id);
  // Another organizer's suggestions are not this reply's to replace.
  if (store.getState().organizer === organizer) {
    if (result._tag === "Success")
      store.setState(() => ({
        suggestions: result.value.suggestions.filter((g) => !settling.has(g.id)),
        suggestionsCovers: result.value.covers,
      }));
    else if (mine)
      store.setState((s) => ({
        suggestions: s.suggestions.some((g) => g.id === mine.id)
          ? s.suggestions
          : [...s.suggestions, mine],
      }));
  }
  if (inFlight === 0) settling.clear();
}
