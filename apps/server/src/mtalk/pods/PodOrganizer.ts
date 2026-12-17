import {
  type EnvironmentId,
  type PodCandidateThread,
  PodError,
  type PodOrganizeInput,
  type PodOrganizeResult,
  type PodOrganizerStatus,
  type PodRecordOptOutInput,
  type PodRulePlacement,
  type PodThreadDigest,
  type ThreadGroup,
  type ThreadId,
} from "@t3tools/contracts";
import {
  computeRulePodPlacements,
  isPodAutoGroupEligible,
  podThreadKey,
  sanitizePodIcon,
  sanitizePodName,
  visiblePodPrs,
} from "@t3tools/shared/mtalk/pods";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProviderRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControl from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import { PodDb, type StoredPodPlacement } from "./PodDb.ts";
import { cheapModelStatus, modelKey, signedInAccounts } from "./cheapModels.ts";
import { readPodDigests } from "./podDigests.ts";
import { POD_ORGANIZE_INSTRUCTIONS, PodOrganizeModelOutput } from "./podPrompts.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const MODEL_BATCH_LIMIT = 80;
const LEASE_TTL_MS = 4 * 60_000;
const QUOTA_RETRY_DELAY_MS = 5 * 60_000;

const quotaSignal = (value: unknown) =>
  value === 429 ||
  (typeof value === "string" &&
    /\b429\b|quota|(?:usage|rate)[ _-]limit|too many requests|resource[ _-]exhausted/i.test(value));

function isQuotaRejection(error: unknown): boolean {
  for (let depth = 0; depth < 6; depth++) {
    if (!Predicate.isObject(error)) return quotaSignal(error);
    if ([error.detail, error.message, error.code, error.status, error.statusCode].some(quotaSignal))
      return true;
    error = error.cause;
  }
  return false;
}

/**
 * Reconciles stored auto-placements against current thread groups. Only a placement previously
 * observed applied (`confirmed = true`) is promoted to an opt-out when ungrouped; unconfirmed
 * placements that were skipped, failed, or raced are deleted without opting out the thread.
 */
export function reconcilePodPlacements(
  prevPlacements: ReadonlyMap<string, StoredPodPlacement>,
  threadByKey: ReadonlyMap<string, Pick<PodCandidateThread, "group">>,
): {
  readonly optOut: ReadonlyArray<string>;
  readonly remove: ReadonlyArray<string>;
  readonly confirm: ReadonlyArray<string>;
} {
  const optOut: string[] = [];
  const remove: string[] = [];
  const confirm: string[] = [];
  for (const [key, prev] of prevPlacements) {
    const current = threadByKey.get(key);
    if (!current) continue;
    if (current.group === null) {
      if (prev.confirmed) optOut.push(key);
      else remove.push(key);
    } else if (current.group.id === prev.groupId) {
      if (!prev.confirmed) confirm.push(key);
    } else {
      remove.push(key);
    }
  }
  return { optOut, remove, confirm };
}

export class PodOrganizer extends Context.Service<
  PodOrganizer,
  {
    readonly status: () => Effect.Effect<PodOrganizerStatus, PodError>;
    readonly digest: (
      threadIds: readonly ThreadId[],
    ) => Effect.Effect<readonly PodThreadDigest[], PodError>;
    readonly organize: (input: PodOrganizeInput) => Effect.Effect<PodOrganizeResult, PodError>;
    readonly recordOptOut: (input: PodRecordOptOutInput) => Effect.Effect<void, PodError>;
  }
>()("t3/mtalk/pods/PodOrganizer") {}

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const sql = yield* SqlClient.SqlClient;
  const providers = yield* ProviderRegistry.ProviderInstanceRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const generator = yield* TextGeneration.TextGeneration;
  const sourceControl = yield* SourceControl.SourceControlProviderRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const random = yield* SecureRandom.SecureRandom;

  const dbPath =
    config.dbPath === ":memory:"
      ? ":memory:"
      : path.join(path.dirname(config.dbPath), "workstreams.sqlite");
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new PodDb(dbPath)),
    (store) => Effect.sync(() => store.close()),
  );

  const store = <A>(fn: () => A) =>
    Effect.try({ try: fn, catch: (cause) => new PodError({ stage: "store", cause }) });

  const json = (value: unknown) =>
    encodeJson(value).pipe(Effect.mapError((cause) => new PodError({ stage: "encode", cause })));

  const retryAt = new Map<string, number>();

  const modelStatus = Effect.fn("PodOrganizer.modelStatus")(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    for (const [key, retry] of retryAt) if (now >= retry) retryAt.delete(key);
    const currentProviders = yield* providers.listInstances.pipe(
      Effect.flatMap((instances) => Effect.forEach(instances, (i) => i.snapshot.getSnapshot)),
    );
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.mapError((cause) => new PodError({ stage: "settings", cause })),
    );
    return cheapModelStatus(currentProviders, currentSettings, now, retryAt);
  });

  const accounts = sourceControl.discover.pipe(
    Effect.map((discovered) => signedInAccounts(discovered.map((p) => p.auth))),
    Effect.orElseSucceed(() => [] as string[]),
  );

  const status = Effect.fn("PodOrganizer.status")(function* () {
    const [modelState, signedIn, lastRunAt] = yield* Effect.all([
      modelStatus(),
      accounts,
      store(() => db.lastRunAt()),
    ]);
    return {
      ...modelState,
      accounts: signedIn,
      lastRunAt,
    };
  });

  const digest = Effect.fn("PodOrganizer.digest")(function* (threadIds: readonly ThreadId[]) {
    const descriptor = yield* environment.getDescriptor;
    return yield* readPodDigests(descriptor.environmentId, threadIds).pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
    );
  });

  const recordOptOut = Effect.fn("PodOrganizer.recordOptOut")(function* (
    input: PodRecordOptOutInput,
  ) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const keys = input.threads.map(podThreadKey);
    yield* store(() => db.setOptOut(keys, input.optedOut, now));
  });

  const organize = Effect.fn("PodOrganizer.organize")(function* (input: PodOrganizeInput) {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    const token = yield* random
      .uuidV4()
      .pipe(Effect.mapError((cause) => new PodError({ stage: "random", cause })));

    const claimed = yield* store(() => db.acquireLease("@pods-organize", token, now, LEASE_TTL_MS));
    if (!claimed) {
      return { placements: [], ran: false, nextAt: yield* store(() => db.failureRetryAt()) };
    }

    return yield* Effect.gen(function* () {
      const prevPlacements = yield* store(() => db.allPlacements());
      const threadByKey = new Map(input.threads.map((t) => [podThreadKey(t), t]));
      const reconciled = reconcilePodPlacements(prevPlacements, threadByKey);
      if (reconciled.optOut.length > 0) {
        yield* store(() => db.setOptOut(reconciled.optOut, true, now));
      }
      for (const key of reconciled.remove) {
        yield* store(() => db.deletePlacement(key));
      }
      for (const key of reconciled.confirm) {
        yield* store(() => db.confirmPlacement(key));
      }

      const optedOutKeys = yield* store(() => db.optedOutKeys());
      const mergedAccounts = [...new Set([...input.accounts, ...(yield* accounts)])];

      // Tier 1: Deterministic rules ($0, zero model calls).
      const rulePlacements = computeRulePodPlacements({
        threads: input.threads,
        accounts: mergedAccounts,
        optedOutKeys,
        nowMs: now,
      });
      const placements: PodRulePlacement[] = [...rulePlacements];
      const placedKeys = new Set(rulePlacements.map(podThreadKey));
      for (const p of rulePlacements) {
        yield* store(() =>
          db.savePlacement({
            key: podThreadKey(p),
            groupId: p.group.id,
            source: "rule",
            placedAt: now,
          }),
        );
      }

      // Tier 2: Cheap-model topic clustering.
      const choice = yield* modelStatus();
      const canRunModel =
        choice.mode !== "manual" && choice.state === "ready" && choice.selection !== null;
      const retryFloor = yield* store(() => db.failureRetryAt());
      if (!canRunModel || (!input.force && retryFloor > now)) {
        yield* store(() => db.setLastRunAt(now));
        return {
          placements,
          ran: rulePlacements.length > 0,
          ...(retryFloor > now ? { nextAt: retryFloor } : {}),
        };
      }

      // Collect existing active Pods (deduplicated by group.id).
      const existingMap = new Map<string, { group: ThreadGroup; samples: string[] }>();
      for (const thread of input.threads) {
        if (!thread.group || thread.excluded || thread.isOrchestrator) continue;
        const entry = existingMap.get(thread.group.id);
        if (entry) {
          if (entry.samples.length < 6) entry.samples.push(thread.title.slice(0, 60));
        } else {
          existingMap.set(thread.group.id, {
            group: thread.group,
            samples: [thread.title.slice(0, 60)],
          });
        }
      }
      const existingGroups = [...existingMap.values()].map((e) => e.group);
      const groupSignature = existingGroups
        .map((g) => `${g.id}:${g.name}`)
        .toSorted()
        .join("|");
      const usedColors = new Set<string>(
        existingGroups.flatMap((g) => (g.icon && g.icon.kind !== "emoji" ? [g.icon.color] : [])),
      );

      const digestByKey = new Map(input.digests.map((d) => [podThreadKey(d), d]));
      const noneByKey = yield* store(() => db.allNone());

      const candidates = input.threads
        .filter((thread) => {
          const key = podThreadKey(thread);
          if (placedKeys.has(key) || optedOutKeys.has(key)) return false;
          if (!isPodAutoGroupEligible(thread, now)) return false;
          if (input.force) return true;
          const prevNone = noneByKey.get(key);
          if (!prevNone) return true;
          const msgDelta = thread.messageCount - prevNone.messageCount;
          const minDelta = prevNone.messageCount <= 2 ? 2 : 5;
          return msgDelta >= minDelta || prevNone.groupSignature !== groupSignature;
        })
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, MODEL_BATCH_LIMIT);

      // Need at least 1 candidate when existing Pods exist, or at least 2 candidates to form a new Pod.
      if (candidates.length === 0 || (existingGroups.length === 0 && candidates.length < 2)) {
        yield* store(() => db.setLastRunAt(now));
        return { placements, ran: rulePlacements.length > 0 };
      }

      const existingPrompt = [...existingMap.values()].map(({ group, samples }) => ({
        groupId: group.id,
        name: group.name,
        sampleThreads: samples,
      }));
      const candidatePrompt = candidates.map((t, index) => {
        const d = digestByKey.get(podThreadKey(t));
        return {
          key: String(index + 1),
          title: t.title.slice(0, 80),
          project: t.project.slice(0, 40),
          ...(t.branch ? { branch: t.branch.slice(0, 40) } : {}),
          prs: visiblePodPrs(t.pullRequests)
            .slice(0, 2)
            .map((pr) => ({ number: pr.number, title: pr.snapshot?.title.slice(0, 40) })),
          ...(d?.firstUser ? { firstUser: d.firstUser.slice(0, 240) } : {}),
          ...(d?.lastUser && d.lastUser !== d.firstUser
            ? { lastUser: d.lastUser.slice(0, 240) }
            : {}),
        };
      });

      const selection = choice.selection!;
      const generated = yield* generator
        .generateWorkstreamJson({
          cwd: path.dirname(config.dbPath),
          modelSelection: selection,
          outputSchema: PodOrganizeModelOutput,
          prompt: `${POD_ORGANIZE_INSTRUCTIONS}\nExisting Pods: ${yield* json(existingPrompt)}\nUngrouped threads: ${yield* json(candidatePrompt)}`,
        })
        .pipe(
          Effect.timeout("3 minutes"),
          Effect.tapError((error) =>
            Effect.gen(function* () {
              if (isQuotaRejection(error)) {
                retryAt.set(
                  modelKey(selection),
                  DateTime.toEpochMillis(yield* DateTime.now) + QUOTA_RETRY_DELAY_MS,
                );
              }
            }),
          ),
          Effect.mapError((cause) => new PodError({ stage: "organize", cause })),
          Effect.result,
        );

      const completedAt = DateTime.toEpochMillis(yield* DateTime.now);
      if (generated._tag !== "Success") {
        const nextAt = yield* store(() => db.recordFailure(completedAt));
        return { placements, ran: rulePlacements.length > 0, nextAt };
      }

      yield* store(() => {
        db.clearFailures();
        db.setLastRunAt(completedAt);
      });

      const assignedIndices = new Set<number>();
      for (const proposal of generated.success.pods) {
        const indices = [
          ...new Set(
            proposal.keys
              .map((k) => Number.parseInt(k, 10) - 1)
              .filter(
                (idx) =>
                  Number.isInteger(idx) &&
                  idx >= 0 &&
                  idx < candidates.length &&
                  !assignedIndices.has(idx),
              ),
          ),
        ];
        if (indices.length === 0) continue;

        let targetGroup: ThreadGroup | null =
          proposal.groupId && existingMap.has(proposal.groupId)
            ? existingMap.get(proposal.groupId)!.group
            : null;

        if (!targetGroup) {
          const sanitized = sanitizePodName(proposal.name, existingGroups);
          if (sanitized.existingGroup) {
            targetGroup = sanitized.existingGroup;
          } else if (sanitized.name && indices.length >= 2) {
            const newId = yield* random
              .uuidV4()
              .pipe(Effect.mapError((cause) => new PodError({ stage: "random", cause })));
            const icon = sanitizePodIcon(
              proposal.icon ?? undefined,
              proposal.color ?? undefined,
              usedColors,
            );
            if (icon.kind !== "emoji") usedColors.add(icon.color);
            targetGroup = { id: newId, name: sanitized.name, icon };
            existingGroups.push(targetGroup);
            existingMap.set(targetGroup.id, { group: targetGroup, samples: [] });
          }
        }

        if (!targetGroup) continue;

        for (const idx of indices) {
          assignedIndices.add(idx);
          const candidate = candidates[idx]!;
          placements.push({
            environmentId: candidate.environmentId,
            threadId: candidate.threadId,
            group: targetGroup,
            source: "model",
          });
          yield* store(() =>
            db.savePlacement({
              key: podThreadKey(candidate),
              groupId: targetGroup.id,
              source: "model",
              placedAt: completedAt,
            }),
          );
        }
      }

      // Record "none" memory for candidates the model intentionally left ungrouped.
      for (let i = 0; i < candidates.length; i++) {
        if (assignedIndices.has(i)) continue;
        const candidate = candidates[i]!;
        yield* store(() =>
          db.saveNone({
            key: podThreadKey(candidate),
            messageCount: candidate.messageCount,
            groupSignature,
            recordedAt: completedAt,
          }),
        );
      }

      return { placements, ran: true };
    }).pipe(
      Effect.ensuring(store(() => db.releaseLease("@pods-organize", token)).pipe(Effect.ignore)),
    );
  });

  return {
    status,
    digest,
    organize,
    recordOptOut,
  };
});

export const layer = Layer.effect(PodOrganizer, make);

export type PodOrganizerEnvironmentId = EnvironmentId;
