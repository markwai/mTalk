import {
  FleetError,
  FleetUsageProvider,
  FleetUsageSnapshot,
  FleetUsageMachine,
  type FleetUsageReading,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as FleetDiagnostics from "../FleetDiagnostics.ts";
import * as FleetService from "../fleet/FleetService.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";

const MAX_AGE_MS = 5 * 60_000;
const MIN_AGE_MS = 60_000;
const empty: FleetUsageSnapshot = { version: 1, gatheredAt: null, machines: [] };
const encode = Schema.encodeSync(Schema.fromJsonString(FleetUsageSnapshot));
const encodeMachines = Schema.encodeSync(Schema.fromJsonString(Schema.Array(FleetUsageMachine)));
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(FleetUsageSnapshot));
// Live source and provider snapshots carry undefined optionals; config RPCs only accept JSON values.
const toJsonSnapshot = Schema.decodeSync(Schema.fromJsonString(FleetUsageSnapshot));
const compactProvider = Schema.decodeUnknownOption(FleetUsageProvider);

/** A reset becoming due also makes the owning Mac's reading due. */
function due(machine: FleetUsageReading, now: number) {
  const readAt = Date.parse(machine.readAt);
  return now - readAt >= MAX_AGE_MS || resetDue(machine, now);
}

function resetDue(machine: FleetUsageReading, now: number) {
  const readAt = Date.parse(machine.readAt);
  if (now - readAt < MIN_AGE_MS) return false;
  return [
    ...machine.sources.flatMap((source) => [
      ...source.accounts.flatMap((account) => account.usageLimits.windows ?? []),
      ...(source.ownAgyUsage?.windows ?? []),
    ]),
    ...machine.providers.flatMap((provider) => provider.usageLimits?.windows ?? []),
  ].some(
    (window) =>
      window.resetsAt && Date.parse(window.resetsAt) > readAt && Date.parse(window.resetsAt) <= now,
  );
}

export class UsageGathering extends Context.Service<
  UsageGathering,
  {
    readonly current: Effect.Effect<FleetUsageSnapshot>;
    readonly changes: Stream.Stream<FleetUsageSnapshot>;
    readonly gather: Effect.Effect<void, FleetError>;
    readonly local: (maxAgeMs: number) => Effect.Effect<FleetUsageReading>;
  }
>()("t3/mtalk/usage/UsageGathering") {}

const make = Effect.gen(function* () {
  const record = yield* FleetDiagnostics.recorder;
  const config = yield* ServerConfig.ServerConfig;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const fleet = yield* FleetService.FleetService;
  const profile = yield* FleetProfileService.FleetProfileService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cachePath = path.join(config.stateDir, "fleet-usage.json");
  const restored = yield* fs.readFileString(cachePath).pipe(
    Effect.flatMap(decode),
    Effect.orElseSucceed(() => empty),
  );
  const state = yield* SubscriptionRef.make(restored);
  const gatherLock = yield* Semaphore.make(1);
  const localLock = yield* Semaphore.make(1);
  let lastLocal: FleetUsageReading | undefined;
  let lastGatherAt = Number.NEGATIVE_INFINITY;
  const failed = new Map<EnvironmentId, { attempts: number; retryAt: number }>();

  const local = Effect.fn("UsageGathering.local")(function* (maxAgeMs: number) {
    const now = yield* Effect.map(DateTime.now, DateTime.toEpochMillis);
    const age = Math.max(MIN_AGE_MS, Math.min(MAX_AGE_MS, maxAgeMs));
    if (lastLocal && now - Date.parse(lastLocal.readAt) < age && !due(lastLocal, now))
      return lastLocal;
    const requestedAge = lastLocal && resetDue(lastLocal, now) ? MIN_AGE_MS : age;
    yield* Effect.all(
      [
        sources.refreshIfOlderThan(requestedAge),
        Effect.forEach(
          (yield* providers.getProviders).filter((provider) => {
            const checkedAt = Date.parse(provider.usageLimits?.checkedAt ?? "");
            return !Number.isFinite(checkedAt) || now - checkedAt >= requestedAge;
          }),
          (provider) => providers.refreshUsageLimits(provider.instanceId, { fresh: true }),
          { concurrency: "unbounded", discard: true },
        ),
      ],
      { concurrency: 2 },
    );
    const descriptor = yield* environment.getDescriptor;
    lastLocal = {
      environmentId: descriptor.environmentId,
      label: descriptor.label || "This machine",
      readAt: DateTime.formatIso(yield* DateTime.now),
      sources: yield* sources.current,
      providers: (yield* providers.getProviders)
        .filter((provider) => provider.usageLimits)
        .flatMap((provider) => Option.toArray(compactProvider(provider))),
    };
    return lastLocal;
  }, localLock.withPermits(1));

  const inScope = (snapshot: FleetUsageSnapshot, view: FleetProfileService.FleetSearchHostView) => {
    if (!view.fleetKnown && !view.departed) return snapshot;
    const ids = new Set(view.environments.map((peer) => peer.environmentId));
    const machines = snapshot.machines.filter(
      (machine) =>
        machine.environmentId === view.localEnvironmentId ||
        (!view.departed && ids.has(machine.environmentId)),
    );
    return machines.length === snapshot.machines.length ? snapshot : { ...snapshot, machines };
  };

  const save = Effect.fn("UsageGathering.save")(function* (next: FleetUsageSnapshot) {
    const encoded = encode(next);
    yield* fs.makeDirectory(config.stateDir, { recursive: true });
    yield* fs.writeFileString(`${cachePath}.tmp`, encoded, { mode: 0o600 });
    yield* fs.rename(`${cachePath}.tmp`, cachePath);
    yield* SubscriptionRef.set(state, toJsonSnapshot(encoded));
  });

  const current = Effect.gen(function* () {
    const snapshot = yield* SubscriptionRef.get(state);
    return inScope(snapshot, yield* profile.searchHostView);
  });
  yield* profile.fleetChanges.pipe(
    Stream.runForEach(() =>
      gatherLock.withPermits(1)(
        Effect.gen(function* () {
          const previous = yield* SubscriptionRef.get(state);
          const view = yield* profile.searchHostView;
          const next = inScope(previous, view);
          if (next === previous) return;
          failed.clear();
          lastGatherAt = Number.NEGATIVE_INFINITY;
          yield* save(next).pipe(Effect.catch(() => record({ stage: "usage", result: "error" })));
        }),
      ),
    ),
    Effect.forkScoped,
  );

  const gather = Effect.fn("UsageGathering.gather")(
    function* () {
      const now = yield* Effect.map(DateTime.now, DateTime.toEpochMillis);
      if (now - lastGatherAt < MIN_AGE_MS) return;
      const previous = yield* SubscriptionRef.get(state);
      const view = yield* profile.searchHostView;
      const own = yield* local(MAX_AGE_MS);
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const machines = new Map(
        previous.machines.map((machine) => [machine.environmentId, machine]),
      );
      machines.set(own.environmentId, {
        ...own,
        lastReachedAt: own.readAt,
        unreachableSince: null,
      });
      const peers = view.departed
        ? []
        : view.environments.filter((peer) => peer.environmentId !== own.environmentId);
      yield* Effect.forEach(
        peers,
        (peer) =>
          Effect.gen(function* () {
            const previous = machines.get(peer.environmentId);
            const failure = failed.get(peer.environmentId);
            if (failure && failure.retryAt > now) return;
            if (previous && !previous.unreachableSince && !due(previous, now)) return;
            const result = yield* fleet.readPeerUsage(peer).pipe(Effect.result);
            if (result._tag === "Success") {
              const reachedAt = DateTime.formatIso(yield* DateTime.now);
              machines.set(peer.environmentId, {
                ...result.success,
                label: peer.label || result.success.label,
                lastReachedAt: reachedAt,
                unreachableSince: null,
              });
              failed.delete(peer.environmentId);
            } else {
              const attempts = (failure?.attempts ?? 0) + 1;
              failed.set(peer.environmentId, {
                attempts,
                retryAt: now + Math.min(MAX_AGE_MS, 30_000 * 2 ** Math.min(attempts - 1, 4)),
              });
              machines.set(
                peer.environmentId,
                previous
                  ? {
                      ...previous,
                      label: peer.label,
                      unreachableSince: previous.unreachableSince ?? nowIso,
                    }
                  : {
                      environmentId: peer.environmentId,
                      label: peer.label,
                      readAt: nowIso,
                      sources: [],
                      providers: [],
                      lastReachedAt: null,
                      unreachableSince: nowIso,
                    },
              );
            }
          }),
        { concurrency: 4 },
      );
      const nextMachines = [...machines.values()].sort((a, b) =>
        a.environmentId.localeCompare(b.environmentId),
      );
      const next: FleetUsageSnapshot = {
        version: 1,
        gatheredAt:
          encodeMachines(previous.machines) === encodeMachines(nextMachines)
            ? previous.gatheredAt
            : nowIso,
        machines: nextMachines,
      };
      const latestView = yield* profile.searchHostView;
      const visible = inScope(
        view.generation === latestView.generation ? next : previous,
        latestView,
      );
      if (encode(previous) !== encode(visible)) yield* save(visible);
      if (peers.length)
        yield* record({
          stage: "usage",
          result: "ok",
          peers: peers.length,
          failed: visible.machines.filter((machine) => machine.unreachableSince !== null).length,
        });
      lastGatherAt = yield* Effect.map(DateTime.now, DateTime.toEpochMillis);
    },
    gatherLock.withPermits(1),
    Effect.mapError((cause) => new FleetError({ message: "Could not gather fleet usage.", cause })),
  );

  return UsageGathering.of({
    current,
    changes: SubscriptionRef.changes(state).pipe(
      Stream.mapEffect(() => current),
      Stream.changesWith((a, b) => encode(a) === encode(b)),
    ),
    gather: gather(),
    local,
  });
});
export const layer = Layer.effect(UsageGathering, make);
