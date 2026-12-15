import {
  PLACEMENT_INSTRUCTIONS,
  PlacementOutput,
  BuildOutput,
  BRIEF_INSTRUCTIONS,
  GOAL_INSTRUCTIONS,
  SUGGEST_INSTRUCTIONS,
  BUILD_INSTRUCTIONS,
  workstreamRoutePrompt,
  routeCandidates,
} from "./prompts.ts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Cache from "effect/Cache";
import * as Option from "effect/Option";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as DateTime from "effect/DateTime";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import {
  WorkstreamError,
  type WorkstreamSendReceipt,
  type WorkstreamSnapshot,
  ProjectId,
  type WorkstreamBriefWriteResult,
  type WorkstreamBriefReadResult,
  type WorkstreamPlaceResult,
  type WorkstreamStatus,
  type WorkstreamPlaceInput,
  type WorkstreamPlacement,
  type WorkstreamBriefWriteInput,
  type WorkstreamGoalsInput,
  type WorkstreamGoalsResult,
  type WorkstreamSuggestion,
  type WorkstreamSuggestionsInput,
  type WorkstreamSuggestionsResult,
  type WorkstreamBuildInput,
  type WorkstreamBuildResult,
  WORKSTREAM_BUILD_START_LIMIT,
  type WorkstreamBrief,
  type WorkstreamActivity,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  placementPrepass,
  shouldPlace,
  threadKey,
  ruleLinks,
  validWorkstreamName,
  workstreamNames,
  placementEligible,
  visiblePrs,
  ownedPr,
  prKey,
  textFingerprint,
} from "@t3tools/shared/mtalk/workstreamPlacement";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as ProviderRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ServerConfig from "../../config.ts";
import * as SourceControl from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { WorkstreamDb } from "./WorkstreamDb.ts";
import { readEvidence, readDigests } from "./WorkstreamEvidence.ts";
import { cheapModelStatus, modelKey, signedInAccounts } from "./cheapModels.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const GoalOutput = Schema.Struct({
  goals: Schema.Array(Schema.Struct({ key: Schema.String, goal: Schema.String })),
});
const BriefOutput = Schema.Struct({
  goal: Schema.String,
  where: Schema.String,
  nextStep: Schema.String,
  replies: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      suggestions: Schema.Array(Schema.String).check(Schema.isMaxLength(3)),
    }),
  ),
});
/** Accepted and dismissed groupings the organizer remembers; the oldest are forgotten first. */
const SETTLED_GROUPINGS_KEPT = 500;
const quotaSignal = (value: unknown) =>
  value === 429 ||
  (typeof value === "string" &&
    /\b429\b|quota|(?:usage|rate)[ _-]limit|too many requests|resource[ _-]exhausted/i.test(value));

function isQuotaRejection(error: unknown) {
  // Providers can wrap the rejection under generic errors. Inspect only known fields, even for cyclic causes.
  for (let depth = 0; depth < 6; depth++) {
    if (!Predicate.isObject(error)) return quotaSignal(error);
    if ([error.detail, error.message, error.code, error.status, error.statusCode].some(quotaSignal))
      return true;
    error = error.cause;
  }
  return false;
}

const suggestionId = (name: string, keys: readonly string[]) =>
  textFingerprint(JSON.stringify([name, keys.toSorted()]));
/** A model's name for a group: an existing name in its stored spelling, or a short valid new one. */
const modelName = (raw: string, names: readonly string[]) => {
  const trimmed = raw
    .replace(/[/\\?#%]/g, " ")
    .replace(/ +/g, " ")
    .trim();
  const existing = names.find((n) => n.toLowerCase() === trimmed.toLowerCase());
  return validWorkstreamName(trimmed) && (existing || trimmed.length <= 40)
    ? (existing ?? trimmed)
    : null;
};
/** Only bounded fields reach the model; reviewer names stay out of the prompt. */
const briefPr = (activity: WorkstreamActivity) => (p: ThreadPullRequestLink) => {
  const s = p.snapshot;
  const entry = activity.prs.find((a) => a.key === prKey(p));
  return {
    number: p.number,
    phase: entry?.phase,
    waitingOn: entry?.waitingOn,
    ...(s
      ? {
          title: s.title.slice(0, 120),
          state: s.state,
          draft: s.isDraft,
          review: s.reviewDecision ?? null,
          checks: s.checksState ?? null,
          mergeability: s.mergeability ?? null,
        }
      : {}),
  };
};

export class WorkstreamOrganizer extends Context.Service<
  WorkstreamOrganizer,
  {
    readonly withNameLock: <A, E, R>(
      name: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly withNameLocks: <A, E, R>(
      names: readonly string[],
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly withSendLock: <A, E, R>(
      sendId: string,
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E, R>;
    readonly sendDecision: (
      sendId: string,
    ) => Effect.Effect<{ target: string; why: string } | null, WorkstreamError>;
    readonly saveSendDecision: (
      sendId: string,
      decision: { target: string; why: string },
    ) => Effect.Effect<void, WorkstreamError>;
    readonly receipt: (
      sendId: string,
    ) => Effect.Effect<WorkstreamSendReceipt | null, WorkstreamError>;
    readonly saveReceipt: (receipt: WorkstreamSendReceipt) => Effect.Effect<void, WorkstreamError>;
    readonly sends: (
      name: string,
      limit?: number,
    ) => Effect.Effect<readonly WorkstreamSendReceipt[], WorkstreamError>;
    readonly route: (
      snapshot: WorkstreamSnapshot,
      text: string,
      environmentId: string,
    ) => Effect.Effect<{ target: string; why: string }, WorkstreamError>;
    readonly claimLead: (
      name: string,
      requested: import("@t3tools/contracts").ThreadId,
    ) => Effect.Effect<import("@t3tools/contracts").ThreadId, WorkstreamError>;
    readonly lead: (
      name: string,
    ) => Effect.Effect<import("@t3tools/contracts").ThreadId | null, WorkstreamError>;
    readonly replaceLead: (
      name: string,
      dead: import("@t3tools/contracts").ThreadId,
      requested: import("@t3tools/contracts").ThreadId,
    ) => Effect.Effect<import("@t3tools/contracts").ThreadId, WorkstreamError>;
    readonly snapshot: (
      input: import("@t3tools/contracts").WorkstreamSnapshot,
      /** Keep the snapshot's goal as the workstream's goal when it has none. */
      adoptGoal?: boolean,
    ) => Effect.Effect<void, WorkstreamError>;
    readonly chatRead: (
      name: string,
    ) => Effect.Effect<import("@t3tools/contracts").WorkstreamSnapshot | null, WorkstreamError>;
    readonly rename: (
      from: string,
      to: string,
      merge: boolean,
    ) => Effect.Effect<void, WorkstreamError>;
    readonly evidence: (
      ids?: Parameters<typeof readDigests>[1],
    ) => Effect.Effect<readonly import("@t3tools/contracts").WorkstreamEvidence[], WorkstreamError>;
    readonly digest: (
      ids: Parameters<typeof readDigests>[1],
    ) => Effect.Effect<readonly import("@t3tools/contracts").WorkstreamDigest[], WorkstreamError>;
    readonly status: () => Effect.Effect<WorkstreamStatus, WorkstreamError>;
    readonly forget: (
      threads: readonly { environmentId: string; threadId: string }[],
    ) => Effect.Effect<void, WorkstreamError>;
    readonly place: (
      input: WorkstreamPlaceInput,
    ) => Effect.Effect<WorkstreamPlaceResult, WorkstreamError>;
    readonly briefRead: (name: string) => Effect.Effect<WorkstreamBriefReadResult, WorkstreamError>;
    readonly briefWrite: (
      input: WorkstreamBriefWriteInput,
    ) => Effect.Effect<WorkstreamBriefWriteResult, WorkstreamError>;
    readonly goals: (
      input: WorkstreamGoalsInput,
    ) => Effect.Effect<WorkstreamGoalsResult, WorkstreamError>;
    readonly suggestions: (
      input: WorkstreamSuggestionsInput,
    ) => Effect.Effect<WorkstreamSuggestionsResult, WorkstreamError>;
    readonly build: (
      input: WorkstreamBuildInput,
    ) => Effect.Effect<WorkstreamBuildResult, WorkstreamError>;
  }
>()("t3/mtalk/workstreams/WorkstreamOrganizer") {}

/** Takes each name's lock in sorted order, so two multi-name holders cannot deadlock. */
export const sortedLocks =
  (lock: {
    readonly withLock: <B, F, S>(
      key: string,
      effect: Effect.Effect<B, F, S>,
    ) => Effect.Effect<B, F, S>;
  }) =>
  <A, E, R>(names: readonly string[], effect: Effect.Effect<A, E, R>) =>
    [...new Set(names)].sort().reduceRight((inner, name) => lock.withLock(name, inner), effect);

export const make = Effect.gen(function* () {
  const sendLock = yield* KeyedLock.make<string>();
  const nameLock = yield* KeyedLock.make<string>();
  const goalLock = yield* KeyedLock.make<"goals">();
  const suggestionLock = yield* KeyedLock.make<"suggestions">();
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const registry = yield* ProviderRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const generator = yield* TextGeneration.TextGeneration;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const sourceControl = yield* SourceControl.SourceControlProviderRegistry;
  const identity = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;
  const sql = yield* SqlClient.SqlClient;
  const db = yield* Effect.acquireRelease(
    Effect.try({
      try: () => new WorkstreamDb(path.join(path.dirname(config.dbPath), "workstreams.sqlite")),
      catch: (cause) => new WorkstreamError({ stage: "store", cause }),
    }),
    (db) => Effect.sync(() => db.close()),
  );
  const store = <A>(fn: () => A) =>
    Effect.try({ try: fn, catch: (cause) => new WorkstreamError({ stage: "store", cause }) });
  const json = (value: unknown) =>
    encodeJson(value).pipe(
      Effect.mapError((cause) => new WorkstreamError({ stage: "encode", cause })),
    );
  const retryAt = new Map<string, number>();
  const generate: typeof generator.generateWorkstreamJson = (input) =>
    generator.generateWorkstreamJson(input).pipe(
      Effect.tapError((error) =>
        Effect.gen(function* () {
          // Provider snapshots can lag an actual quota rejection.
          if (isQuotaRejection(error)) {
            retryAt.set(
              modelKey(input.modelSelection),
              DateTime.toEpochMillis(yield* DateTime.now) + 300_000,
            );
          }
        }),
      ),
    );
  const modelStatus = Effect.fn("WorkstreamOrganizer.modelStatus")(function* () {
    const providers = yield* registry.listInstances.pipe(
      Effect.flatMap((instances) => Effect.forEach(instances, (i) => i.snapshot.getSnapshot)),
    );
    const config = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new WorkstreamError({ stage: "settings", cause })),
    );
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const [key, retry] of retryAt) if (now >= retry) retryAt.delete(key);
    return cheapModelStatus(providers, config, now, retryAt);
  });
  const accounts = yield* Effect.cachedWithTTL(
    sourceControl.discover.pipe(
      Effect.map((discovered) => signedInAccounts(discovered.map((p) => p.auth))),
    ),
    "10 minutes",
  );
  const defaultBranches = yield* Cache.makeWith(
    Effect.fn("WorkstreamOrganizer.defaultBranch")(function* (projectId: ProjectId) {
      const project = yield* projects
        .get(projectId)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isNone(project)) return null;
      const cwd = project.value.workspaceRoot;
      return yield* sourceControl.resolve({ cwd }).pipe(
        Effect.flatMap((provider) => provider.getDefaultBranch({ cwd })),
        Effect.orElseSucceed(() => null),
      );
    }),
    {
      capacity: 1_000,
      timeToLive: (exit) =>
        exit._tag === "Success" && exit.value !== null ? "1 hour" : "2 minutes",
    },
  );
  const status = Effect.fn("WorkstreamOrganizer.status")(function* () {
    return {
      ...(yield* modelStatus()),
      accounts: yield* accounts,
      placements: yield* store(() => db.placements()),
    };
  });
  const briefRead = Effect.fn("WorkstreamOrganizer.briefRead")((name: string) =>
    store(() => ({ brief: db.brief(name), goal: db.goal(name) })),
  );
  const place = Effect.fn("WorkstreamOrganizer.place")(function* (input: WorkstreamPlaceInput) {
    const choice = yield* modelStatus();
    if (choice.mode === "manual") return { placements: [], ran: false };
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const token = yield* random
      .uuidV4()
      .pipe(Effect.mapError((cause) => new WorkstreamError({ stage: "random", cause })));
    if (!(yield* store(() => db.claim("@placement", token, now))))
      return { placements: [], ran: false, nextAt: yield* store(() => db.placementNextAt()) };
    const placements = yield* Effect.gen(function* () {
      const remembered = new Map(
        (yield* store(() => db.placements())).map((p) => [threadKey(p), p]),
      );
      const names = workstreamNames(input.threads);
      const nameSet = yield* json(names);
      const eligible = input.threads.filter((t) =>
        shouldPlace(t, remembered.get(threadKey(t)), now, nameSet),
      );
      const rules = placementPrepass(input.threads, input.accounts, now).filter((r) =>
        placementEligible(r.thread, now),
      );
      const results: WorkstreamPlacement[] = rules.map((r) => ({
        environmentId: r.thread.environmentId,
        threadId: r.thread.threadId,
        name: r.name,
        model: choice.model ?? "Rule",
        reason: "rule",
        rule: r.reason,
        via: { environmentId: r.via.environmentId, threadId: r.via.threadId },
        messageCount: r.thread.messageCount,
        recordedAt: now,
      }));
      const remaining = eligible.filter((t) => !results.some((p) => threadKey(p) === threadKey(t)));
      // A failed cross-machine tag write can retry the saved proposal without another model call.
      const pending = remaining.filter((t) => {
        const p = remembered.get(threadKey(t));
        return p?.name != null && now - (p.recordedAt ?? 0) < 600_000;
      });
      results.push(...pending.map((t) => remembered.get(threadKey(t))!));
      const batch = remaining.filter((t) => !pending.includes(t)).slice(0, 80);
      if (
        batch.length &&
        choice.state === "ready" &&
        choice.selection &&
        (yield* store(() => db.placementReady(now)))
      ) {
        const storedGoalLines = new Map(
          (yield* store(() => db.goalLines(batch))).map((line) => [threadKey(line), line.goal]),
        );
        const context = batch.map((t, i) => {
          const d = input.digests.find((d) => threadKey(d) === threadKey(t));
          const goalLine = storedGoalLines.get(threadKey(t));
          return {
            key: String(i + 1),
            title: t.title.slice(0, 80),
            ...(goalLine ? { goal: goalLine.slice(0, 160) } : {}),
            project: t.project.slice(0, 40),
            branch: t.branch?.slice(0, 40),
            prs: visiblePrs(t)
              .filter((p) => ownedPr(p, input.accounts))
              .slice(0, 2)
              .map((p) => ({ number: p.number, title: p.snapshot?.title.slice(0, 40) })),
            firstUser: d?.firstUser.slice(0, 240),
            lastUser: d?.lastUser.slice(0, 240),
            links: batch.flatMap((b, j) =>
              i !== j && ruleLinks(t, b, input.accounts) ? [String(j + 1)] : [],
            ),
          };
        });
        const existingGoals = yield* store(() =>
          names.map((name) => {
            const goal = db.goal(name);
            const brief = goal ? null : db.brief(name);
            return { name, goal: goal ?? brief?.goal ?? "" };
          }),
        );
        const generated = yield* generate({
          cwd: path.dirname(config.dbPath),
          modelSelection: choice.selection!,
          outputSchema: PlacementOutput,
          prompt: `${PLACEMENT_INSTRUCTIONS} Existing workstreams: ${yield* json(existingGoals)}. Threads: ${yield* json(context)}`,
        }).pipe(
          Effect.timeout("3 minutes"),
          Effect.mapError((cause) => new WorkstreamError({ stage: "placement", cause })),
          Effect.result,
        );
        const completedAt = DateTime.toEpochMillis(yield* DateTime.now);
        yield* store(() => db.placementResult(completedAt, generated._tag === "Success"));
        if (generated._tag === "Success") {
          const answered = batch.map((t, i) => {
            const group = generated.success.workstreams.find((w) => w.keys.includes(String(i + 1)));
            const name = group ? modelName(group.name, names) : null;
            const goal =
              group && name
                ? group.goal.replace(/\s+/g, " ").trim().replace(/\.$/, "").slice(0, 400)
                : "";
            return { t, name, goal };
          });
          // A new workstream needs at least two threads; a lone thread waits for a better fit.
          const newNameCounts = new Map<string, number>();
          for (const a of answered)
            if (a.name && !names.includes(a.name))
              newNameCounts.set(a.name, (newNameCounts.get(a.name) ?? 0) + 1);
          const acceptedNames = answered.flatMap(({ name }) =>
            name && (names.includes(name) || (newNameCounts.get(name) ?? 0) >= 2) ? [name] : [],
          );
          const finalNameSet = yield* json([...new Set([...names, ...acceptedNames])].sort());
          for (const { t, name: proposed, goal } of answered) {
            const name =
              proposed && !names.includes(proposed) && (newNameCounts.get(proposed) ?? 0) < 2
                ? null
                : proposed;
            results.push({
              environmentId: t.environmentId,
              threadId: t.threadId,
              name,
              model: choice.model!,
              reason: "model",
              messageCount: t.messageCount,
              recordedAt: completedAt,
              nameSet: finalNameSet,
            });
            if (name && goal)
              yield* store(() => {
                if (!db.brief(name) && db.goal(name) === null) db.saveGoal(name, goal);
              });
          }
        }
      }
      yield* store(() => {
        for (const p of results) db.savePlacement(p);
      });
      return results;
    }).pipe(Effect.ensuring(store(() => db.release("@placement", token)).pipe(Effect.orDie)));
    return { placements, ran: true, nextAt: yield* store(() => db.placementNextAt()) };
  });
  const briefWrite = Effect.fn("WorkstreamOrganizer.briefWrite")(function* (
    input: WorkstreamBriefWriteInput,
  ) {
    const choice = yield* modelStatus();
    if (choice.state !== "ready" || !choice.selection)
      return { brief: (yield* briefRead(input.name)).brief, written: false };
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const token = yield* random
      .uuidV4()
      .pipe(Effect.mapError((cause) => new WorkstreamError({ stage: "random", cause })));
    if (!(yield* store(() => db.claim(input.name, token, now, input.activity, input.refresh))))
      return { brief: (yield* briefRead(input.name)).brief, written: false };
    return yield* Effect.gen(function* () {
      const digests = input.digests.slice(0, 12);
      const generated = yield* generate({
        cwd: path.dirname(config.dbPath),
        modelSelection: choice.selection!,
        outputSchema: BriefOutput,
        prompt: `${BRIEF_INSTRUCTIONS} Workstream: ${yield* json(input.name)}. Threads: ${yield* json(digests.map((d, i) => ({ key: String(i + 1), title: d.title, state: d.state, firstUser: d.firstUser, lastUser: d.lastUser, ownerMessages: d.ownerMessages, lastAssistant: d.lastAssistant })))}. Unavailable thread context (do not infer contents): ${yield* json((input.unavailable ?? []).map((t) => ({ title: t.title })))}. PRs: ${yield* json(input.prs.slice(0, 40).map(briefPr(input.activity)))}`,
      }).pipe(
        Effect.timeout("3 minutes"),
        Effect.mapError((cause) => new WorkstreamError({ stage: "brief", cause })),
      );
      const brief: WorkstreamBrief = {
        ...generated,
        name: input.name,
        model: choice.model!,
        writtenAt: now,
        activity: input.activity,
        replies: generated.replies.flatMap((r) => {
          const d = digests.find((_, i) => String(i + 1) === r.key);
          return d
            ? [
                {
                  environmentId: d.environmentId,
                  threadId: d.threadId,
                  suggestions: r.suggestions,
                },
              ]
            : [];
        }),
      };
      yield* store(() => db.saveBrief(brief));
      return { brief, written: true };
    }).pipe(Effect.ensuring(store(() => db.release(input.name, token, true)).pipe(Effect.orDie)));
  });
  const goals = Effect.fn("WorkstreamOrganizer.goals")(function* (input: WorkstreamGoalsInput) {
    const requested = [...input.label, ...input.read];
    const stale = (lines: ReturnType<WorkstreamDb["goalLines"]>) =>
      input.label.filter(
        (t) => lines.find((l) => threadKey(l) === threadKey(t))?.covers !== t.covers,
      );
    const stored = yield* store(() => db.goalLines(requested));
    if (!stale(stored).length) return { goals: stored, labeled: true };
    // One writer at a time: a second device asking for the same threads finds them written.
    return yield* goalLock.withLock(
      "goals",
      Effect.gen(function* () {
        const before = yield* store(() => db.goalLines(requested));
        const batch = stale(before);
        const choice = yield* modelStatus();
        if (!batch.length || choice.state !== "ready" || !choice.selection)
          return { goals: before, labeled: !batch.length };
        const previous = (t: (typeof batch)[number]) =>
          before.find((l) => threadKey(l) === threadKey(t))?.goal;
        const context = batch.map((t, i) => ({
          key: String(i + 1),
          title: t.title.slice(0, 120),
          previousGoal: previous(t),
          first: t.firstUser.slice(0, 400),
          latest: t.ownerMessages.slice(-3).map((m) => m.slice(0, 500)),
        }));
        const generated = yield* generate({
          cwd: path.dirname(config.dbPath),
          modelSelection: choice.selection,
          outputSchema: GoalOutput,
          prompt: `${GOAL_INSTRUCTIONS} Threads: ${yield* json(context)}`,
        }).pipe(Effect.timeout("90 seconds"), Effect.result);
        if (generated._tag === "Failure") return { goals: before, labeled: false };
        let written = 0;
        for (const [i, t] of batch.entries()) {
          const answer = generated.success.goals
            .find((g) => g.key === String(i + 1))
            ?.goal.replace(/\s+/g, " ")
            .trim()
            .slice(0, 140);
          // "=" keeps the wording, so a bare "yes" never rewrites a line the owner has read. With
          // nothing to keep, the title stands in so the thread is not asked about again.
          const goal = answer === "=" ? (previous(t) ?? t.title.trim().slice(0, 140)) : answer;
          if (!goal) continue;
          written += 1;
          yield* store(() =>
            db.saveGoalLine({
              environmentId: t.environmentId,
              threadId: t.threadId,
              goal,
              covers: t.covers,
            }),
          );
        }
        return {
          goals: yield* store(() => db.goalLines(requested)),
          labeled: written === batch.length,
        };
      }),
    );
  });
  const suggestions = Effect.fn("WorkstreamOrganizer.suggestions")(function* (
    input: WorkstreamSuggestionsInput,
  ) {
    const stored = (state: ReturnType<WorkstreamDb["suggestionState"]>) => ({
      suggestions: state.suggestions,
      covers: state.covers,
    });
    const names = input.existing.map((e) => e.name);
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const state = yield* store(() =>
      input.resolve.length
        ? db.updateSuggestionState((s) => {
            // The owner answered for what they were shown; the stored suggestion stands in for a
            // client that sends only its id. A renamed grouping is settled under both names.
            const records = input.resolve.flatMap((r) => {
              const shown = s.suggestions.find((g) => g.id === r.id);
              const suggested = r.suggested ?? shown?.name;
              const keys = (r.threads ?? shown?.threads ?? []).map(threadKey);
              return suggested && keys.length
                ? [...new Set([suggested, r.name ?? suggested])].map((name) => ({ name, keys }))
                : [];
            });
            return {
              ...s,
              // Another device's run may have rewritten a suggestion since the owner saw it, so
              // the threads they answered for also leave any stored suggestion of that name.
              suggestions: s.suggestions.flatMap((g) => {
                if (input.resolve.some((r) => r.id === g.id)) return [];
                const settled = new Set(
                  records.flatMap((r) => (same(r.name, g.name) ? r.keys : [])),
                );
                const threads = g.threads.filter((t) => !settled.has(threadKey(t)));
                if (threads.length === g.threads.length) return [g];
                return threads.length >= (names.includes(g.name) ? 1 : 2)
                  ? [{ ...g, id: suggestionId(g.name, threads.map(threadKey)), threads }]
                  : [];
              }),
              resolved: [...s.resolved, ...records].slice(-SETTLED_GROUPINGS_KEPT),
            };
          })
        : db.suggestionState(),
    );
    // Too few threads to group needs no model, so it neither waits for the floor nor starts one.
    const nothing = input.threads.length < (names.length ? 1 : 2);
    const due = (s: typeof state, now: number) =>
      input.covers !== "" &&
      input.covers !== s.covers &&
      (nothing || s.ranAt === null || now - s.ranAt >= 600_000);
    if (!due(state, DateTime.toEpochMillis(yield* DateTime.now))) return stored(state);
    if (nothing)
      return stored(
        yield* store(() =>
          db.updateSuggestionState((s) => ({ ...s, covers: input.covers, suggestions: [] })),
        ),
      );
    // One writer at a time: a second device asking about the same threads finds them written.
    return yield* suggestionLock.withLock(
      "suggestions",
      Effect.gen(function* () {
        const before = yield* store(() => db.suggestionState());
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const choice = yield* modelStatus();
        if (!due(before, now) || choice.state !== "ready" || !choice.selection)
          return stored(before);
        // Counted before the model answers, so an interrupted run still waits out the floor.
        yield* store(() => db.updateSuggestionState((s) => ({ ...s, ranAt: now })));
        const keyOf = new Map(input.threads.map((t, i) => [threadKey(t), String(i + 1)]));
        const present = (groups: readonly { name: string; keys: readonly string[] }[]) =>
          groups
            .map((g) => ({ name: g.name, keys: g.keys.flatMap((k) => keyOf.get(k) ?? []) }))
            .filter((g) => g.keys.length);
        const generated = yield* generate({
          cwd: path.dirname(config.dbPath),
          modelSelection: choice.selection,
          outputSchema: PlacementOutput,
          prompt: `${SUGGEST_INSTRUCTIONS} Existing workstreams: ${yield* json(input.existing.map((e) => ({ name: e.name, goal: e.goal.slice(0, 200) })))}. Previous: ${yield* json(present(before.suggestions.filter((g) => g.source === "model").map((g) => ({ name: g.name, keys: g.threads.map(threadKey) }))))}. Rejected: ${yield* json(present(before.resolved).slice(-50))}. Threads: ${yield* json(input.threads.map((t, i) => ({ key: String(i + 1), goal: t.goal.slice(0, 160), project: t.project.slice(0, 40) })))}`,
        }).pipe(Effect.timeout("90 seconds"), Effect.result);
        // A failed run keeps what the owner is looking at and waits out the floor before retrying.
        if (generated._tag === "Failure") return stored(yield* store(() => db.suggestionState()));
        type Loose = (typeof input.threads)[number];
        // Built at write time from the freshly read record of what the owner settled, so a
        // grouping dismissed while the model ran is still left out.
        const build = (resolved: typeof before.resolved): WorkstreamSuggestion[] => {
          const taken = new Set<string>();
          const groups: {
            name: string;
            goal: string;
            source: WorkstreamSuggestion["source"];
            members: Loose[];
          }[] = [];
          const usedBy = new Map<string, ReadonlySet<number>>();
          const add = (
            name: string,
            goal: string,
            source: WorkstreamSuggestion["source"],
            candidates: readonly Loose[],
          ) => {
            // The owner's answer holds per thread: a thread is not offered again for a name it was
            // settled under, and any group takes at most one thread from a settled grouping,
            // however many entries the model spreads that effort over.
            const used = new Set(usedBy.get(name.toLowerCase()));
            const members = candidates.filter((t) => {
              const key = threadKey(t);
              if (taken.has(key)) return false;
              if (resolved.some((r) => same(r.name, name) && r.keys.includes(key))) return false;
              const records = resolved.flatMap((r, i) => (r.keys.includes(key) ? [i] : []));
              if (records.some((i) => used.has(i))) return false;
              for (const i of records) used.add(i);
              return true;
            });
            // One row per name: a project that shares an effort's name joins it.
            const group = groups.find((g) => same(g.name, name));
            // A new workstream needs two threads; one thread may join a workstream that exists.
            if (!group && members.length < (names.includes(name) ? 1 : 2)) return;
            usedBy.set(name.toLowerCase(), used);
            for (const t of members) taken.add(threadKey(t));
            if (group) group.members.push(...members);
            else groups.push({ name, goal, source, members });
          };
          for (const group of generated.success.workstreams) {
            const name = modelName(group.name, names);
            if (!name) continue;
            add(
              name,
              group.goal.replace(/\s+/g, " ").trim().replace(/\.$/, "").slice(0, 200),
              "model",
              [...new Set(group.keys)].flatMap((key) => {
                const t = input.threads[Number(key) - 1];
                return t && String(Number(key)) === key ? [t] : [];
              }),
            );
          }
          // What the model left over is gathered by project, so only true one-offs stay loose.
          const projects = new Map<string, Loose[]>();
          for (const t of input.threads) {
            // A long project title still names its group, cut to what a new name may be.
            const name = taken.has(threadKey(t))
              ? null
              : (modelName(t.project, names) ?? modelName(t.project.slice(0, 40), names));
            if (name) projects.set(name, [...(projects.get(name) ?? []), t]);
          }
          for (const [name, members] of projects) add(name, "", "project", members);
          return groups.map((g) => ({
            id: suggestionId(g.name, g.members.map(threadKey)),
            name: g.name,
            goal: g.goal,
            source: g.source,
            threads: g.members.map((t) => ({
              environmentId: t.environmentId,
              threadId: t.threadId,
            })),
          }));
        };
        return stored(
          yield* store(() =>
            db.updateSuggestionState((s) => ({
              ...s,
              covers: input.covers,
              suggestions: build(s.resolved),
            })),
          ),
        );
      }),
    );
  });
  const build = Effect.fn("WorkstreamOrganizer.build")(function* (input: WorkstreamBuildInput) {
    const choice = yield* modelStatus();
    if (choice.state !== "ready" || !choice.selection) return { plan: null };
    const names = input.existing.map((e) => e.name);
    const generated = yield* generate({
      cwd: path.dirname(config.dbPath),
      modelSelection: choice.selection,
      outputSchema: BuildOutput,
      prompt: `${BUILD_INSTRUCTIONS} Request: ${yield* json(input.text)}. Existing workstreams: ${yield* json(input.existing.map((e) => ({ name: e.name, goal: e.goal.slice(0, 200) })))}. Threads: ${yield* json(input.threads.map((t, i) => ({ key: String(i + 1), goal: t.goal.slice(0, 160), project: t.project.slice(0, 40), workstream: t.workstream })))}`,
    }).pipe(Effect.timeout("90 seconds"), Effect.result);
    const name = generated._tag === "Success" ? modelName(generated.success.name, names) : null;
    if (generated._tag === "Failure" || !name) return { plan: null };
    const threads = [...new Set(generated.success.keys)].flatMap((key) => {
      const t = input.threads[Number(key) - 1];
      return t && String(Number(key)) === key
        ? [{ environmentId: t.environmentId, threadId: t.threadId }]
        : [];
    });
    const start = generated.success.start
      .map((s) => ({
        title: s.title.replace(/\s+/g, " ").trim().slice(0, 100),
        prompt: s.prompt.trim().slice(0, 4000),
      }))
      .filter((s) => s.prompt)
      .slice(0, WORKSTREAM_BUILD_START_LIMIT);
    // A plan that gathers nothing and starts nothing is no answer.
    if (!threads.length && !start.length) return { plan: null };
    return {
      plan: {
        name,
        goal: generated.success.goal.replace(/\s+/g, " ").trim().replace(/\.$/, "").slice(0, 200),
        threads,
        start,
      },
    };
  });
  const route = Effect.fn("Workstreams.route")(function* (
    snapshot: WorkstreamSnapshot,
    text: string,
    local: string,
  ) {
    const unavailable = new WorkstreamError({ stage: "routing" });
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const { members, candidates } = routeCandidates(snapshot, local, now);
    return yield* Effect.gen(function* () {
      const choice = yield* modelStatus();
      if (choice.state !== "ready" || !choice.selection) return yield* unavailable;
      const result = yield* generate({
        cwd: path.dirname(config.dbPath),
        modelSelection: choice.selection,
        outputSchema: Schema.Struct({ target: Schema.String, why: Schema.String }),
        prompt: workstreamRoutePrompt({
          goal: snapshot.goal.slice(0, 2000),
          text: text.slice(0, 2000),
          candidates,
        }),
      });
      const member = members[candidates.findIndex((m) => m.key === result.target)];
      // An imported thread ID must never be interpreted as a launch instruction.
      if (
        member
          ? member.threadId === "new" || member.threadId === "answer"
          : result.target !== "new" && result.target !== "answer"
      )
        return yield* unavailable;
      return {
        target: member?.threadId ?? result.target,
        why: result.why.trim().slice(0, 160) || "This continues its recent work",
      };
    }).pipe(
      Effect.timeout("15 seconds"),
      Effect.mapError(() => unavailable),
    );
  });
  const environmentId = (yield* identity.getDescriptor).environmentId;
  // Capture SQL in the service layer, not in transports.

  return WorkstreamOrganizer.of({
    withNameLock: nameLock.withLock,
    withNameLocks: sortedLocks(nameLock),
    withSendLock: sendLock.withLock,
    sendDecision: Effect.fn("Workstreams.sendDecision")((id) => store(() => db.sendDecision(id))),
    saveSendDecision: Effect.fn("Workstreams.saveSendDecision")((id, decision) =>
      store(() => db.saveSendDecision(id, decision)),
    ),
    receipt: Effect.fn("Workstreams.receipt")((id) => store(() => db.receipt(id))),
    saveReceipt: Effect.fn("Workstreams.saveReceipt")((receipt) =>
      store(() => db.saveReceipt(receipt)),
    ),
    sends: Effect.fn("Workstreams.sends")((name, limit) => store(() => db.sends(name, limit))),
    route,
    lead: Effect.fn("WorkstreamOrganizer.lead")((name) => store(() => db.lead(name))),
    replaceLead: Effect.fn("WorkstreamOrganizer.replaceLead")((name, dead, requested) =>
      store(() => db.replaceLead(name, dead, requested)),
    ),
    claimLead: Effect.fn("WorkstreamOrganizer.claimLead")((name, requested) =>
      store(() => db.claimLead(name, requested)),
    ),
    snapshot: Effect.fn("WorkstreamOrganizer.snapshot")((input, adoptGoal) =>
      store(() => {
        db.saveSnapshot(input);
        const goal = input.goal.trim().slice(0, 400);
        if (adoptGoal && goal && !db.brief(input.name) && db.goal(input.name) === null)
          db.saveGoal(input.name, goal);
      }),
    ),
    chatRead: Effect.fn("WorkstreamOrganizer.chatRead")((name) => store(() => db.snapshot(name))),
    status,
    // Callers hold both names' locks (withNameLocks) around the whole rename.
    rename: Effect.fn("WorkstreamOrganizer.rename")((from, to, merge) =>
      store(() => db.rename(from, to, merge)),
    ),
    forget: Effect.fn("WorkstreamOrganizer.forget")((threads) => store(() => db.forget(threads))),
    place,
    briefRead,
    briefWrite,
    goals,
    suggestions,
    build,
    evidence: Effect.fn("WorkstreamOrganizer.evidence")(function* (ids) {
      const records = yield* readEvidence(environmentId, ids).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const threadProjects = records.length
        ? yield* sql<{
            thread_id: string;
            project_id: string;
          }>`SELECT thread_id,project_id FROM orchestration_v2_projection_threads WHERE ${sql.in(
            "thread_id",
            records.map((r) => r.threadId),
          )} AND deleted_at IS NULL`.pipe(
            Effect.mapError((cause) => new WorkstreamError({ stage: "evidence", cause })),
          )
        : [];
      const requestedProjects = new Set(threadProjects.map((t) => t.project_id));
      const branches = new Map(
        yield* Effect.forEach([...requestedProjects], (id) =>
          Cache.get(defaultBranches, ProjectId.make(id)).pipe(
            Effect.map((branch) => [id, branch] as const),
          ),
        ),
      );
      return records.map((e) => ({
        ...e,
        defaultBranch:
          branches.get(threadProjects.find((p) => p.thread_id === e.threadId)?.project_id ?? "") ??
          null,
      }));
    }),
    digest: Effect.fn("WorkstreamOrganizer.digest")((ids) =>
      readDigests(environmentId, ids).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
    ),
  });
});
export const layer = Layer.effect(WorkstreamOrganizer, make);
