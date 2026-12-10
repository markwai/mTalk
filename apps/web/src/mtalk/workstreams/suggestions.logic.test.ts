import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import {
  EnvironmentId,
  ThreadId,
  WorkstreamThread,
  type WorkstreamSuggestion,
  type WorkstreamSuggestionsInput,
  type WorkstreamSuggestionsResult,
} from "@t3tools/contracts";
import { goalFingerprint } from "@t3tools/shared/mtalk/workstreamPlacement";
import { threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import {
  answersSent,
  receivedSuggestions,
  settleSuggestion,
  suggestionRequest,
} from "./suggestions.logic";

const decodeThread = Schema.decodeSync(WorkstreamThread);
const now = Date.parse("2026-12-07T12:00:00Z");
const here = EnvironmentId.make("here");
const asleep = EnvironmentId.make("asleep");
const thread = (id: string, environmentId = here) =>
  decodeThread({
    environmentId,
    threadId: ThreadId.make(id),
    title: id,
    project: "App",
    repository: "github.com/acme/app",
    defaultBranch: "main",
    branch: "feature",
    worktreePath: "/worktrees/feature",
    tags: [],
    personal: false,
    excluded: false,
    scheduled: false,
    settledAt: null,
    updatedAt: "2026-12-07T10:00:00Z",
    snoozed: false,
    waiting: false,
    reply: false,
    working: false,
    failed: false,
    plan: false,
    pullRequests: [],
    messageCount: 2,
    latestMessageId: "m2",
    finished: true,
  });
const digest = (t: WorkstreamThread) => ({
  environmentId: t.environmentId,
  threadId: t.threadId,
  title: t.title,
  messageCount: 2,
  latestMessageId: "m2",
  firstUser: `Do ${t.title}`,
  lastUser: `Do ${t.title}`,
  ownerMessages: [`Do ${t.title}`],
  lastAssistant: "",
  finished: true,
});
const line = (t: WorkstreamThread) =>
  [
    threadKey(t),
    {
      environmentId: t.environmentId,
      threadId: t.threadId,
      goal: `Do ${t.title}`,
      covers: goalFingerprint(digest(t)),
    },
  ] as const;

it("asks the organizer to regroup once every reachable thread has its goal line", () => {
  const a = thread("a");
  const b = thread("b");
  const away = thread("away", asleep);
  const request = (patch: Partial<Parameters<typeof suggestionRequest>[0]> = {}) =>
    suggestionRequest({
      covers: "old",
      organizerReady: true,
      connected: [here],
      ungrouped: [a, b, away],
      threads: [a, b, away],
      workstreams: [],
      workstreamGoals: {},
      digests: [digest(a), digest(b)],
      digestMissing: new Set(),
      digestMachines: new Map(),
      goalLines: new Map([line(a), line(b)]),
      goalLinesRead: new Set([a, b, away].map(threadKey)),
      goalAttempts: new Map(),
      attempt: null,
      now,
      ...patch,
    });
  // The first request only reads what the organizer stored.
  expect(request({ covers: null })).toEqual({ resolve: [], covers: "", threads: [], existing: [] });
  // A machine that is asleep, with a thread nobody can read, does not hold the others back.
  const ready = request();
  expect(ready?.threads.map((t) => t.threadId)).toEqual(["a", "b"]);
  expect(request({ covers: ready!.covers })).toBeNull();
  expect(request({ organizerReady: false })).toBeNull();
  // A reachable thread still waiting for its digest or its goal line does.
  expect(request({ connected: [here, asleep] })).toBeNull();
  expect(request({ goalLines: new Map([line(a)]), goalLinesRead: new Set() })).toBeNull();
  expect(request({ digests: [digest(a), { ...digest(b), ownerMessages: ["More"] }] })).toBeNull();
  // The organizer regroups at most once in ten minutes, so the same threads are not asked again.
  const attempt = { covers: ready!.covers, at: now - 60_000 };
  expect(request({ attempt })).toBeNull();
  expect(request({ attempt, now: now + 600_000 })).not.toBeNull();
});

it("puts a suggestion back when the organizer did not record the owner's answer", async () => {
  const suggestion = (id: string): WorkstreamSuggestion => ({
    id,
    name: id.toUpperCase(),
    goal: "",
    source: "model",
    threads: [{ environmentId: here, threadId: ThreadId.make(id) }],
  });
  const [one, two] = [suggestion("one"), suggestion("two")];
  let state: {
    organizer: EnvironmentId | null;
    suggestions: readonly WorkstreamSuggestion[];
    suggestionsCovers?: string;
  } = { organizer: here, suggestions: [one, two] };
  const store = {
    getState: () => state,
    setState: (update: (s: typeof state) => Partial<typeof state>) => {
      state = { ...state, ...update(state) };
    },
  };
  type Reply = { _tag: "Success"; value: WorkstreamSuggestionsResult } | { _tag: "Failure" };
  const sent: WorkstreamSuggestionsInput[] = [];
  const replies: ((reply: Reply) => void)[] = [];
  const resolve = (request: { input: WorkstreamSuggestionsInput }) => {
    sent.push(request.input);
    return new Promise<Reply>((reply) => replies.push(reply));
  };
  const shown = (g: WorkstreamSuggestion) => ({ id: g.id, name: g.name, threads: g.threads });
  // The row leaves at once, and the organizer is told what the owner was looking at.
  const failed = settleSuggestion(shown(one), undefined, store, resolve);
  expect(state.suggestions).toEqual([two]);
  expect(sent[0]!.resolve).toEqual([{ id: "one", suggested: "ONE", threads: one.threads }]);
  replies[0]!({ _tag: "Failure" });
  await failed;
  expect(state.suggestions).toEqual([two, one]);
  // Replies can arrive in either order. The earlier answer's reply still lists the second row,
  // and must not show it again whether that row's own answer is on its way or already recorded.
  for (const order of [
    [1, 2],
    [4, 3],
  ]) {
    state = { organizer: here, suggestions: [one, two] };
    const first = settleSuggestion(shown(one), "Renamed", store, resolve);
    const second = settleSuggestion(shown(two), undefined, store, resolve);
    expect(sent.at(-2)!.resolve[0]!.name).toBe("Renamed");
    const answers = [
      { suggestions: [two], covers: "c" },
      { suggestions: [], covers: "c" },
    ];
    for (const index of order) {
      replies[index]!({ _tag: "Success", value: answers[(index - 1) % 2]! });
      await (index % 2 ? first : second);
      expect(state.suggestions).toEqual([]);
    }
    expect(state.suggestionsCovers).toBe("c");
  }
  // A background reply asked for before an answer is dropped, since it may still list the row;
  // one asked for while the answer is on its way leaves that row out.
  state = { organizer: here, suggestions: [one, two] };
  const before = answersSent();
  expect(receivedSuggestions(before, [one, two])).toEqual([one, two]);
  const answered = settleSuggestion(shown(one), undefined, store, resolve);
  expect(receivedSuggestions(before, [one, two])).toBeNull();
  expect(receivedSuggestions(answersSent(), [one, two])).toEqual([two]);
  // The organizer changed while the answer was on its way: its reply, recorded or not, says
  // nothing about the new organizer's suggestions.
  state = { organizer: asleep, suggestions: [two], suggestionsCovers: "theirs" };
  replies[5]!({ _tag: "Success", value: { suggestions: [], covers: "c" } });
  await answered;
  expect(state).toEqual({ organizer: asleep, suggestions: [two], suggestionsCovers: "theirs" });
  const unrecorded = settleSuggestion(shown(two), undefined, store, resolve);
  state = { organizer: here, suggestions: [one], suggestionsCovers: "theirs" };
  replies[6]!({ _tag: "Failure" });
  await unrecorded;
  expect(state).toEqual({ organizer: here, suggestions: [one], suggestionsCovers: "theirs" });
  // With no organizer to tell, the row stays: nothing would remember the answer.
  state = { organizer: null, suggestions: [one] };
  await settleSuggestion(shown(one), undefined, store, resolve);
  expect(state.suggestions).toEqual([one]);
  expect(sent).toHaveLength(7);
});
