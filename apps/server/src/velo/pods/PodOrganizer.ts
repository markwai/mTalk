import {
  type EnvironmentId,
  type PodArea,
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
} from "@t3tools/shared/velo/pods";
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
import {
  POD_AREAS_INSTRUCTIONS,
  POD_ORGANIZE_INSTRUCTIONS,
  PodAreasModelOutput,
  PodOrganizeModelOutput,
} from "./podPrompts.ts";

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const MODEL_BATCH_LIMIT = 80;
const AREAS_PROMPT_LIMIT = 120;
const MAX_POD_AREAS = 7;
const LEASE_TTL_MS = 7 * 60_000;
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
 * observed applied (`confirmed = true`) is promoted to an opt-out when ungrouped or moved to
 * another group; unconfirmed placements that were skipped, failed, or raced are deleted without
 * opting out the thread.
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
    } else if (prev.confirmed) {
      optOut.push(key);
    } else {
      remove.push(key);
    }
  }
  return { optOut, remove, confirm };
}

export interface PodFoldGroupEntry {
  readonly group: ThreadGroup;
  readonly members: ReadonlyArray<PodCandidateThread>;
  readonly hasOrchestrator: boolean;
}

/**
 * Validates model-proposed singleton-Pod folds so only active, non-orchestrated, non-opted-out
 * 1-thread Pods can fold into a distinct target Pod without cycles or chains.
 */
export function resolvePodFoldPlacements(input: {
  readonly proposals: ReadonlyArray<{ readonly fromGroupId: string; readonly intoGroupId: string }>;
  readonly groupEntries: ReadonlyMap<string, PodFoldGroupEntry>;
  readonly optedOutKeys: ReadonlySet<string>;
}): ReadonlyArray<PodRulePlacement> {
  const placements: PodRulePlacement[] = [];
  const foldedFromIds = new Set<string>();
  const foldedIntoIds = new Set<string>();

  for (const proposal of input.proposals) {
    const fromId = proposal.fromGroupId.trim();
    const intoId = proposal.intoGroupId.trim();
    if (!fromId || !intoId || fromId === intoId) continue;
    if (foldedFromIds.has(fromId) || foldedIntoIds.has(fromId) || foldedFromIds.has(intoId)) {
      continue;
    }
    const fromEntry = input.groupEntries.get(fromId);
    const intoEntry = input.groupEntries.get(intoId);
    if (!fromEntry || !intoEntry) continue;
    if (fromEntry.hasOrchestrator || fromEntry.members.length !== 1) continue;
    const soleMember = fromEntry.members[0]!;
    if (soleMember.excluded || soleMember.scheduled || soleMember.settledAt !== null) continue;
    if (input.optedOutKeys.has(podThreadKey(soleMember))) continue;

    foldedFromIds.add(fromId);
    foldedIntoIds.add(intoId);
    placements.push({
      environmentId: soleMember.environmentId,
      threadId: soleMember.threadId,
      group: intoEntry.group,
      expectedGroup: fromEntry.group,
      source: "model",
    });
  }

  return placements;
}

/**
 * Sanitizes and deduplicates model-proposed macro Areas against current active Pod keys (`p1..`)
 * and stray thread keys (`t1..`), preserving existing Area IDs when topics stay stable.
 */
export function resolvePodAreasFromModel(input: {
  readonly proposals: ReadonlyArray<{
    readonly areaId?: string | null | undefined;
    readonly name: string;
    readonly icon?: string | null | undefined;
    readonly color?: string | null | undefined;
    readonly keys: ReadonlyArray<string>;
  }>;
  readonly existingAreas: ReadonlyArray<PodArea>;
  readonly podKeyToGroupId: ReadonlyMap<string, string>;
  readonly threadKeyToMemberKey: ReadonlyMap<string, string>;
  readonly nextId: () => string;
}): ReadonlyArray<PodArea> {
  const existingById = new Map(input.existingAreas.map((a) => [a.id, a]));
  const existingAsGroups: ThreadGroup[] = input.existingAreas.map((a) => ({
    id: a.id,
    name: a.name,
    ...(a.icon ? { icon: a.icon } : {}),
  }));
  const usedAreaIds = new Set<string>();
  const usedPodKeys = new Set<string>();
  const usedThreadKeys = new Set<string>();
  const usedColors = new Set<string>();
  const resolved: PodArea[] = [];

  for (const proposal of input.proposals) {
    if (resolved.length >= MAX_POD_AREAS) break;
    const groupIds: string[] = [];
    const threadKeys: string[] = [];
    for (const rawKey of proposal.keys) {
      const key = rawKey.trim().toLowerCase();
      if (key.startsWith("p")) {
        const groupId = input.podKeyToGroupId.get(key);
        if (groupId && !usedPodKeys.has(key)) {
          usedPodKeys.add(key);
          groupIds.push(groupId);
        }
      } else if (key.startsWith("t")) {
        const memberKey = input.threadKeyToMemberKey.get(key);
        if (memberKey && !usedThreadKeys.has(key)) {
          usedThreadKeys.add(key);
          threadKeys.push(memberKey);
        }
      }
    }
    if (groupIds.length === 0 && threadKeys.length === 0) continue;

    let matchedExisting =
      proposal.areaId && existingById.has(proposal.areaId) && !usedAreaIds.has(proposal.areaId)
        ? existingById.get(proposal.areaId)!
        : null;
    const sanitized = sanitizePodName(proposal.name, existingAsGroups);
    if (
      !matchedExisting &&
      sanitized.existingGroup &&
      !usedAreaIds.has(sanitized.existingGroup.id)
    ) {
      matchedExisting = existingById.get(sanitized.existingGroup.id) ?? null;
    }

    const name = (sanitized.name ?? matchedExisting?.name ?? "").slice(0, 40).trim();
    if (!name) continue;
    const id = matchedExisting ? matchedExisting.id : input.nextId();
    usedAreaIds.add(id);

    const icon = sanitizePodIcon(
      proposal.icon ??
        (matchedExisting?.icon?.kind === "lucide" ? matchedExisting.icon.name : undefined),
      proposal.color ??
        (matchedExisting?.icon && matchedExisting.icon.kind !== "emoji"
          ? matchedExisting.icon.color
          : undefined),
      usedColors,
    );
    if (icon.kind !== "emoji") usedColors.add(icon.color);

    resolved.push({
      id,
      name,
      icon,
      groupIds,
      threadKeys,
    });
  }

  return resolved;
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
>()("t3/velo/pods/PodOrganizer") {}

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
    const [modelState, signedIn, lastRunAt, areas] = yield* Effect.all([
      modelStatus(),
      accounts,
      store(() => db.lastRunAt()),
      store(() => db.allAreas()),
    ]);
    return {
      ...modelState,
      accounts: signedIn,
      lastRunAt,
      areas,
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
      return {
        placements: [],
        ran: false,
        nextAt: yield* store(() => db.failureRetryAt()),
        areas: yield* store(() => db.allAreas()),
      };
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

      // Tier 2: Cheap-model topic clustering + macro Areas.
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
          areas: yield* store(() => db.allAreas()),
        };
      }

      // Collect existing active Pods (deduplicated by group.id), tracking members & orchestrators.
      const existingMap = new Map<
        string,
        {
          group: ThreadGroup;
          samples: string[];
          members: PodCandidateThread[];
          hasOrchestrator: boolean;
        }
      >();
      for (const thread of input.threads) {
        if (!thread.group || thread.excluded) continue;
        let entry = existingMap.get(thread.group.id);
        if (!entry) {
          entry = {
            group: thread.group,
            samples: [],
            members: [],
            hasOrchestrator: false,
          };
          existingMap.set(thread.group.id, entry);
        }
        if (thread.isOrchestrator) {
          entry.hasOrchestrator = true;
        } else {
          entry.members.push(thread);
          if (entry.samples.length < 6) entry.samples.push(thread.title.slice(0, 60));
        }
      }
      // Drop orchestrator-only shells that have no active non-orchestrator member threads.
      for (const [id, entry] of existingMap) {
        if (entry.members.length === 0) existingMap.delete(id);
      }

      const existingGroups = [...existingMap.values()].map((e) => e.group);
      const groupSignature = `v2|${existingGroups
        .map((g) => `${g.id}:${g.name}`)
        .toSorted()
        .join("|")}`;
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

      const singletonPods = [...existingMap.values()].filter((entry) => {
        if (entry.hasOrchestrator || entry.members.length !== 1) return false;
        const sole = entry.members[0]!;
        return (
          !sole.excluded &&
          !sole.scheduled &&
          sole.settledAt === null &&
          !optedOutKeys.has(podThreadKey(sole))
        );
      });

      const selection = choice.selection!;
      let ranModel = false;
      const shouldRunPodPass =
        (candidates.length > 0 && (existingGroups.length > 0 || candidates.length >= 2)) ||
        (input.force === true && singletonPods.length >= 2);

      if (shouldRunPodPass) {
        const existingPrompt = [...existingMap.values()].map(({ group, samples, members }) => ({
          groupId: group.id,
          name: group.name,
          memberCount: members.length,
          sampleThreads: samples,
        }));
        const singletonPrompt = singletonPods.map(({ group, members }) => ({
          groupId: group.id,
          name: group.name,
          threadTitle: members[0]!.title.slice(0, 80),
          project: members[0]!.project.slice(0, 40),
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

        const generated = yield* generator
          .generateWorkstreamJson({
            cwd: path.dirname(config.dbPath),
            modelSelection: selection,
            outputSchema: PodOrganizeModelOutput,
            prompt: `${POD_ORGANIZE_INSTRUCTIONS}\nExisting Pods: ${yield* json(existingPrompt)}\nSingleton Pods (candidates to fold if overlapping): ${yield* json(singletonPrompt)}\nUngrouped threads: ${yield* json(candidatePrompt)}`,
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
          return {
            placements,
            ran: rulePlacements.length > 0,
            nextAt,
            areas: yield* store(() => db.allAreas()),
          };
        }

        ranModel = true;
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
              existingMap.set(targetGroup.id, {
                group: targetGroup,
                samples: [],
                members: [],
                hasOrchestrator: false,
              });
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

        const foldPlacements = resolvePodFoldPlacements({
          proposals: generated.success.foldPods ?? [],
          groupEntries: existingMap,
          optedOutKeys,
        });
        for (const fold of foldPlacements) {
          placements.push(fold);
          yield* store(() =>
            db.savePlacement({
              key: podThreadKey(fold),
              groupId: fold.group.id,
              source: "model",
              placedAt: completedAt,
            }),
          );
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
      }

      // Macro Zoom (Areas): cluster post-placement active Pods + remaining active stray threads into 3-7 Areas.
      const effectiveGroupByKey = new Map<string, ThreadGroup>();
      for (const thread of input.threads) {
        if (thread.group) effectiveGroupByKey.set(podThreadKey(thread), thread.group);
      }
      for (const placement of placements) {
        effectiveGroupByKey.set(podThreadKey(placement), placement.group);
      }

      const postPodMap = new Map<
        string,
        { group: ThreadGroup; samples: string[]; projects: Set<string> }
      >();
      const postStrays: PodCandidateThread[] = [];
      for (const thread of input.threads) {
        if (thread.excluded || thread.isOrchestrator || thread.settledAt !== null) continue;
        const key = podThreadKey(thread);
        const group = effectiveGroupByKey.get(key) ?? null;
        if (group) {
          let entry = postPodMap.get(group.id);
          if (!entry) {
            entry = { group, samples: [], projects: new Set() };
            postPodMap.set(group.id, entry);
          }
          if (entry.samples.length < 5) entry.samples.push(thread.title.slice(0, 60));
          if (thread.project) entry.projects.add(thread.project.slice(0, 40));
        } else {
          postStrays.push(thread);
        }
      }

      const activePods = [...postPodMap.values()]
        .toSorted((a, b) => a.group.id.localeCompare(b.group.id))
        .slice(0, AREAS_PROMPT_LIMIT);
      const activeStrays = postStrays
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, Math.max(0, AREAS_PROMPT_LIMIT - activePods.length));

      const areasSig = `v1|${activePods
        .map((p) => `${p.group.id}:${p.group.name}`)
        .join("|")}#${activeStrays.map(podThreadKey).toSorted().join(",")}`;
      let currentAreas = yield* store(() => db.allAreas());
      const storedAreasSig = yield* store(() => db.areasSignature());

      if (
        activePods.length + activeStrays.length > 0 &&
        (input.force === true || storedAreasSig !== areasSig || currentAreas.length === 0)
      ) {
        const podKeyToGroupId = new Map<string, string>();
        const podsPrompt = activePods.map((entry, idx) => {
          const key = `p${idx + 1}`;
          podKeyToGroupId.set(key, entry.group.id);
          return {
            key,
            name: entry.group.name,
            projects: [...entry.projects].slice(0, 3),
            sampleThreads: entry.samples,
          };
        });
        const threadKeyToMemberKey = new Map<string, string>();
        const straysPrompt = activeStrays.map((thread, idx) => {
          const key = `t${idx + 1}`;
          threadKeyToMemberKey.set(key, podThreadKey(thread));
          return {
            key,
            title: thread.title.slice(0, 80),
            project: thread.project.slice(0, 40),
          };
        });
        const existingAreasPrompt = currentAreas.map((area) => ({
          areaId: area.id,
          name: area.name,
        }));

        const areaGenerated = yield* generator
          .generateWorkstreamJson({
            cwd: path.dirname(config.dbPath),
            modelSelection: selection,
            outputSchema: PodAreasModelOutput,
            prompt: `${POD_AREAS_INSTRUCTIONS}\nExisting Areas: ${yield* json(existingAreasPrompt)}\nActive Pods: ${yield* json(podsPrompt)}\nUngrouped threads: ${yield* json(straysPrompt)}`,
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
            Effect.mapError((cause) => new PodError({ stage: "areas", cause })),
            Effect.result,
          );

        const areasCompletedAt = DateTime.toEpochMillis(yield* DateTime.now);
        if (areaGenerated._tag === "Success") {
          const areaUuids: string[] = [];
          for (let i = 0; i < areaGenerated.success.areas.length; i++) {
            areaUuids.push(
              yield* random
                .uuidV4()
                .pipe(Effect.mapError((cause) => new PodError({ stage: "random", cause }))),
            );
          }
          let uuidCursor = 0;
          const nextAreas = resolvePodAreasFromModel({
            proposals: areaGenerated.success.areas,
            existingAreas: currentAreas,
            podKeyToGroupId,
            threadKeyToMemberKey,
            nextId: () => areaUuids[uuidCursor++] ?? `area-${uuidCursor}`,
          });
          if (nextAreas.length > 0) {
            yield* store(() => {
              db.replaceAreas(nextAreas, areasSig, areasCompletedAt);
              db.clearFailures();
              db.setLastRunAt(areasCompletedAt);
            });
            currentAreas = [...nextAreas];
            ranModel = true;
          }
        } else {
          const nextAt = yield* store(() => db.recordFailure(areasCompletedAt));
          return {
            placements,
            ran: ranModel || rulePlacements.length > 0,
            nextAt,
            areas: currentAreas,
          };
        }
      } else if (!ranModel) {
        yield* store(() => db.setLastRunAt(now));
      }

      return {
        placements,
        ran: ranModel || rulePlacements.length > 0,
        areas: currentAreas,
      };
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
