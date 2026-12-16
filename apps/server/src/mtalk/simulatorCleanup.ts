import {
  LOCAL_DEVICE_HOST_ID,
  type DeviceError,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceSummary,
  type ServerSettings,
  type SimulatorCleanupInput,
  type ThreadId,
} from "@t3tools/contracts";
import {
  backgroundWorkHoldsCompletion,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { DeviceReadiness } from "../device/DeviceService.ts";
import { threadHasQueuedTurnStart } from "../orchestration-v2/ThreadSettlementService.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import type { ProcessRunner } from "../processRunner.ts";

type Row = NonNullable<DeviceServiceState["simulatorCleanup"]>[number];
export interface PersistedSimulatorOwnership {
  readonly deviceId: string;
  readonly name: string;
  readonly bootId: string;
  readonly keepRunning: boolean;
}
export interface SimulatorOwnershipStore {
  readonly load: Effect.Effect<ReadonlyArray<PersistedSimulatorOwnership>>;
  readonly save: (entries: ReadonlyArray<PersistedSimulatorOwnership>) => Effect.Effect<void>;
}
export interface CleanupHost {
  readonly pressure: Effect.Effect<number | null>;
  readonly threadIdle: (id: ThreadId, since: number | null) => Effect.Effect<boolean>;
  readonly inspect: (
    ready: DeviceReadiness,
    deviceId: string,
  ) => Effect.Effect<{ bootId: string | null; busy: boolean } | null>;
  readonly inspectOffline?: (
    deviceId: string,
  ) => Effect.Effect<{ bootId: string | null; busy: boolean } | null>;
  readonly ownership?: SimulatorOwnershipStore;
}

const SIMULATOR_UUID_RE = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
export const SIMULATOR_OWNERSHIP_FILENAME = "simulator-cleanup-ownership.json";

const PersistedSimulatorOwnershipSchema = Schema.Struct({
  deviceId: Schema.String.check(Schema.isPattern(SIMULATOR_UUID_RE)),
  name: Schema.String.check(Schema.isMinLength(1)),
  bootId: Schema.String.check(Schema.isMinLength(1)),
  keepRunning: Schema.Boolean,
});
const PersistedSimulatorOwnershipJsonSchema = Schema.fromJsonString(
  Schema.Array(PersistedSimulatorOwnershipSchema),
);
const decodePersistedOwnership = Schema.decodeUnknownEffect(PersistedSimulatorOwnershipJsonSchema);
const encodePersistedOwnership = Schema.encodeEffect(PersistedSimulatorOwnershipJsonSchema);

function deduplicateOwnership(
  entries: ReadonlyArray<PersistedSimulatorOwnership>,
): ReadonlyArray<PersistedSimulatorOwnership> {
  const seen = new Set<string>();
  const unique: PersistedSimulatorOwnership[] = [];
  for (const entry of entries) {
    const key = entry.deviceId.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return unique;
}

export const makeFileSimulatorOwnershipStore = Effect.fn("SimulatorCleanup.makeOwnershipStore")(
  function* (fs: FileSystem.FileSystem, path: Path.Path, stateDir: string) {
    const filePath = path.join(stateDir, SIMULATOR_OWNERSHIP_FILENAME);
    const writeLock = yield* Semaphore.make(1);
    return {
      load: fs.readFileString(filePath).pipe(
        Effect.flatMap(decodePersistedOwnership),
        Effect.map(deduplicateOwnership),
        Effect.orElseSucceed(() => [] as ReadonlyArray<PersistedSimulatorOwnership>),
      ),
      save: (entries) =>
        writeLock.withPermit(
          Effect.gen(function* () {
            const payload = `${yield* encodePersistedOwnership([...entries])}\n`;
            const tmpPath = `${filePath}.tmp`;
            yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
            yield* fs.writeFileString(tmpPath, payload);
            yield* fs.rename(tmpPath, filePath);
          }).pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not persist simulator cleanup ownership", { cause }),
            ),
          ),
        ),
    } satisfies SimulatorOwnershipStore;
  },
);

export function inspectSimulatorOffline(
  runner: ProcessRunner["Service"],
  deviceId: string,
): Effect.Effect<{ bootId: string | null; busy: boolean } | null> {
  const run: DeviceReadiness["run"] = (command, args, options) =>
    runner
      .run({
        command,
        args,
        timeout: Duration.millis(options?.timeoutMs ?? 3000),
        timeoutBehavior: "timedOutResult",
      })
      .pipe(
        Effect.map((result) => ({
          stdout: result.stdout,
          stderr: result.stderr,
          code: result.timedOut ? 124 : Number(result.code ?? 127),
        })),
        Effect.catch((cause) => Effect.succeed({ stdout: "", stderr: String(cause), code: 127 })),
      );
  return inspectSimulator({ run }, deviceId);
}

// Look only at simulator and development tools. A new launchd_sim for the same UDID
// is a different boot, even when it appears between two successive device listings.
export const inspectSimulator = Effect.fn("SimulatorCleanup.inspect")(function* (
  ready: Pick<DeviceReadiness, "run" | "hubPid" | "agentDaemonPid">,
  deviceId: string,
) {
  const ids = yield* ready.run(
    "/usr/bin/pgrep",
    ["-x", "launchd_sim|xcodebuild|Xcode|Simulator|simctl|xctest|debugserver|lldb|maestro"],
    { timeoutMs: 3000 },
  );
  if (ids.code === 1 && !ids.stdout.trim() && !ids.stderr.trim())
    return { bootId: null, busy: false };
  if (ids.code !== 0 || !/^\d+(\s+\d+)*$/.test(ids.stdout.trim())) return null;
  const processes = yield* ready.run(
    "/usr/bin/env",
    [
      "LC_ALL=C",
      "/bin/ps",
      "-ww",
      "-p",
      ids.stdout.trim().split(/\s+/).join(","),
      "-o",
      "pid=,ppid=,lstart=,args=",
    ],
    { timeoutMs: 3000 },
  );
  if (processes.code !== 0) return null;
  const targetId = deviceId.toUpperCase();
  let bootId: string | null = null;
  let busy = false;
  for (const line of processes.stdout.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/.exec(line);
    if (!match) return null;
    const [, pid, parent, start, command] = match;
    if (!command) return null;
    if (/(?:^|\/)launchd_sim\s/.test(command)) {
      if (
        command.toUpperCase().endsWith("/" + targetId + "/DATA/VAR/RUN/LAUNCHD_BOOTSTRAP.PLIST")
      ) {
        if (bootId) return null;
        bootId = pid + "-" + start;
      }
      continue;
    }
    // A cached agent-device runner waits for input even when its last session is idle.
    if (
      Number(parent) === ready.agentDaemonPid &&
      command.includes("AgentDeviceRunnerUITests/RunnerTests/testCommand")
    )
      continue;
    if (
      /^(?:.*\/Contents\/MacOS\/)?Xcode(?:\s|$)/.test(command) ||
      /(?:^|\/)simctl list(?:\s|$)/.test(command)
    )
      continue;
    const simctl = /(?:^|\/)simctl \S+ ([a-f\d-]{36})(?:\s|$)/i.exec(command);
    const destinations = [...command.matchAll(/ -destination[ =](?!-)(.*?)(?= -|$)/gi)];
    if (simctl?.[1] && simctl[1].toUpperCase() !== targetId) continue;
    if (
      destinations.length &&
      destinations.every(([arg]) => {
        const target = /\bid=([a-f\d-]{36})\b/i.exec(arg)?.[1];
        return target
          ? target.toUpperCase() !== targetId
          : /\bplatform=(?:macOS|iOS|tvOS|watchOS|visionOS|tvOS Simulator|watchOS Simulator|visionOS Simulator)\s*(?:,|$)/i.test(
              arg,
            );
      })
    )
      continue;
    busy = true;
  }
  if (bootId && !busy) {
    // Other local servers and SSH hosts serve viewers outside our proxy.
    // Only our own hub and Android-only hubs are safe to ignore.
    const hubs = yield* ready.run(
      "/usr/bin/pgrep",
      [
        "-fl",
        "/tools/expo-device-hub[/@][^/ ]+/node_modules/expo-device-hub/dist/server/cli[.]mjs( |$)",
      ],
      { timeoutMs: 3000 },
    );
    const output = hubs.stdout.trim();
    const absent = hubs.code === 1 && !output;
    const accountedFor =
      hubs.code === 0 &&
      output.split("\n").every((line) => {
        const match = /^\s*([1-9]\d*)\s+.*\/cli\.mjs(.*)$/.exec(line);
        if (!match) return false;
        if (Number(match[1]) === ready.hubPid) return true;
        const args = match[2]!;
        return (
          args.match(/\s--platform\b/g)?.length === 1 &&
          /\s--platform[ =]android(?:\s|$)/.test(args)
        );
      });
    busy = hubs.stderr.trim() !== "" || (!absent && !accountedFor);
  }
  return { bootId, busy };
});

export function cleanupHost(
  projections: ProjectionStoreV2["Service"],
  pressure: CleanupHost["pressure"],
  extras?: {
    readonly ownership?: SimulatorOwnershipStore;
    readonly inspectOffline?: CleanupHost["inspectOffline"];
  },
): CleanupHost {
  return {
    pressure,
    inspect: inspectSimulator,
    ...(extras?.inspectOffline ? { inspectOffline: extras.inspectOffline } : {}),
    ...(extras?.ownership ? { ownership: extras.ownership } : {}),
    threadIdle: Effect.fn("SimulatorCleanup.threadIdle")(
      function* (id, since) {
        const thread = yield* projections.getThreadShell(id);
        // Deleted owners lose their shell but retain a tombstone, unlike unknown owners.
        if (thread === null) return (yield* projections.findThread(id))?.deletedAt != null;
        const now = yield* Clock.currentTimeMillis;
        return (
          thread.activeRunId === null &&
          thread.activityRunStatus == null &&
          !threadHasQueuedTurnStart(thread, now) &&
          !thread.pendingGuestMessageCount &&
          (since === null || (thread.latestRunCompletedAt?.epochMilliseconds ?? 0) <= since) &&
          thread.pendingRuntimeRequest === null &&
          !thread.runningSubagentCount &&
          !backgroundWorkHoldsCompletion(
            (thread.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
          ) &&
          (yield* projections.getThreadRecords(id, ["runs"], {
            runStatuses: ["queued", "preparing", "starting", "running", "waiting"],
          })).runs.length === 0
        );
      },
      Effect.orElseSucceed(() => false),
    ),
  };
}

export const makeSimulatorCleanup = Effect.fn("SimulatorCleanup.make")(function* (options: {
  host: CleanupHost | undefined;
  settings: Effect.Effect<
    Pick<
      ServerSettings,
      | "simulatorIdleMinutes"
      | "simulatorMemoryPressure"
      | "enableDeviceSupport"
      | "enableAgentDeviceAccess"
    >,
    DeviceError
  >;
  state: Effect.Effect<DeviceServiceState>;
  publish: (rows: ReadonlyArray<Row>) => Effect.Effect<void>;
  current: Effect.Effect<DeviceReadiness | null>;
  ensureReady?: Effect.Effect<DeviceReadiness | null>;
  opening: (id: string) => boolean;
  retire: (sessions: ReadonlyArray<DeviceSession>) => Effect.Effect<void>;
  agentClaim: (name: string) => boolean;
  sessionName: (session: DeviceSession) => Effect.Effect<string>;
  shutdown: (ready: DeviceReadiness, deviceId: string) => Effect.Effect<void, DeviceError>;
}) {
  const { host } = options;
  const rows = new Map<string, Row>();
  const viewers = new Map<string, number>();
  const peers = new Map<string, Set<string>>();
  const reconnectUntil = new Map<string, number>();
  const stopping = new Map<string, Deferred.Deferred<void>>();
  const releasedOwners = new Map<string, Set<ThreadId>>();
  const sweeping = yield* Semaphore.make(1);
  const persistLock = yield* Semaphore.make(1);
  const wakeFailedBoots = new Set<string>();
  let persistedNonEmpty = false;
  let generation = 0;
  const clearWakeFailure = (id: string) => {
    const prefix = `${id}:`;
    for (const key of wakeFailedBoots) {
      if (key.startsWith(prefix)) wakeFailedBoots.delete(key);
    }
  };
  const persistOwnership = () =>
    host?.ownership
      ? persistLock.withPermit(
          Effect.suspend(() => {
            const snapshot = [...rows.values()].map(({ deviceId, name, bootId, keepRunning }) => ({
              deviceId,
              name,
              bootId,
              keepRunning,
            }));
            persistedNonEmpty = snapshot.length > 0;
            return host.ownership!.save(snapshot);
          }),
        )
      : Effect.void;
  const publishCurrent = Effect.suspend(() => options.publish([...rows.values()]));
  const update = (id: string, row?: Row, openGeneration = generation) =>
    Effect.suspend(() => {
      if (openGeneration !== generation) return Effect.void;
      const prior = rows.get(id);
      if (prior?.bootId !== row?.bootId) {
        peers.delete(id);
        reconnectUntil.delete(id);
        releasedOwners.delete(id);
        clearWakeFailure(id);
      }
      const ownershipChanged =
        prior?.bootId !== row?.bootId ||
        prior?.keepRunning !== row?.keepRunning ||
        prior?.name !== row?.name;
      if (ownershipChanged) clearWakeFailure(id);
      // Identity invalidates an in-flight check even when a short visit leaves no visible change.
      if (row) rows.set(id, row);
      else rows.delete(id);
      if (
        prior?.bootId === row?.bootId &&
        prior?.name === row?.name &&
        prior?.keepRunning === row?.keepRunning &&
        prior?.idleSince === row?.idleSince &&
        prior?.stopAt === row?.stopAt
      )
        return Effect.void;
      return ownershipChanged
        ? persistOwnership().pipe(Effect.andThen(publishCurrent))
        : publishCurrent;
    });

  // Restore boot-owned rows persisted across server restarts when device cleanup is still allowed.
  if (host?.ownership) {
    const saved = yield* host.ownership.load;
    if (saved.length > 0) {
      persistedNonEmpty = true;
      const settings = yield* options.settings.pipe(Effect.orElseSucceed(() => null));
      if (settings?.enableDeviceSupport && settings.enableAgentDeviceAccess) {
        for (const entry of saved) {
          rows.set(entry.deviceId.toUpperCase(), {
            deviceId: entry.deviceId,
            name: entry.name,
            bootId: entry.bootId,
            keepRunning: entry.keepRunning,
            idleSince: null,
            stopAt: null,
          });
        }
        yield* publishCurrent;
      } else if (settings !== null) {
        yield* persistOwnership();
      }
    }
  }
  const reset = (deviceId: string, expected?: Row) =>
    Effect.suspend(() => {
      const id = deviceId.toUpperCase();
      clearWakeFailure(id);
      const row = rows.get(id);
      if (expected && row !== expected) return Effect.void;
      return row ? update(id, { ...row, idleSince: null, stopAt: null }) : Effect.void;
    });
  const view = (id: string) => {
    const deviceId = id.toUpperCase();
    return Effect.acquireRelease(
      Effect.gen(function* () {
        viewers.set(deviceId, (viewers.get(deviceId) ?? 0) + 1);
        yield* reset(deviceId);
      }),
      () =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const remaining = (viewers.get(deviceId) ?? 1) - 1;
          if (remaining) viewers.set(deviceId, remaining);
          else {
            viewers.delete(deviceId);
            // Bridge panel open → first frame and socket replacement, even at critical pressure.
            if (rows.has(deviceId)) reconnectUntil.set(deviceId, now + 5000);
          }
        }),
    );
  };
  const peer = (deviceId: string, session: string | null, open: boolean) =>
    Effect.suspend(() => {
      const id = deviceId.toUpperCase();
      if (!rows.has(id)) return Effect.void;
      if (open) {
        const active = peers.get(id) ?? new Set<string>();
        // An offer without a usable close key protects the rest of this boot.
        active.add(session ?? "");
        peers.set(id, active);
        return reset(id);
      }
      if (session) peers.get(id)?.delete(session);
      return Effect.void;
    });

  // The hub treats "already booted" as success. Only a successful, non-idempotent
  // simctl boot gives this process authority over the resulting boot.
  const boot = Effect.fn("SimulatorCleanup.boot")(function* (
    ready: DeviceReadiness,
    device: DeviceSummary,
    openGeneration: number,
  ) {
    if (
      !host ||
      device.hostId !== LOCAL_DEVICE_HOST_ID ||
      device.platform !== "ios" ||
      device.physical ||
      !/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(device.id)
    )
      return false;
    const result = yield* ready.run("/usr/bin/xcrun", ["simctl", "boot", device.id], {
      timeoutMs: 120_000,
    });
    if (result.code !== 0) return false;
    const info = yield* host.inspect(ready, device.id);
    if (info?.bootId) {
      const settings = yield* options.settings.pipe(Effect.orElseSucceed(() => null));
      if (settings?.enableDeviceSupport && settings.enableAgentDeviceAccess)
        yield* update(
          device.id.toUpperCase(),
          {
            deviceId: device.id,
            name: device.name,
            bootId: info.bootId,
            keepRunning: false,
            idleSince: null,
            stopAt: null,
          },
          openGeneration,
        );
    }
    yield* ready.devices.attach(device);
    return true;
  });

  const deadline = (minutes: number, level: number | null, since: number) =>
    since + (level === 4 ? 0 : level === 2 ? 5 : minutes) * 60_000;

  const check = Effect.fn("SimulatorCleanup.check")(
    function* (row: Row, manual: boolean) {
      const id = row.deviceId.toUpperCase();
      const unchanged = () => rows.get(id) === row && !viewers.has(id) && !options.opening(id);
      if (!host || !unchanged()) return;
      const checkedAt = yield* Clock.currentTimeMillis;
      const localSessions = (state: DeviceServiceState) =>
        state.sessions.filter(
          (s) => s.hostId === LOCAL_DEVICE_HOST_ID && s.deviceId.toUpperCase() === id,
        );
      const sessions = localSessions(yield* options.state);
      const names = yield* Effect.forEach(sessions, options.sessionName);
      const claims = sessions.flatMap((session, i) => {
        const name = names[i]!;
        return options.agentClaim(name) ? [{ session, name }] : [];
      });
      const owners = new Set(releasedOwners.get(id));
      for (const session of sessions) owners.add(session.threadId);
      const released: DeviceSession[] = [];

      // Re-read pressure before the slow safety probes, including after every daemon close.
      const validate = Effect.gen(function* () {
        if (!unchanged()) return null;
        const settings = yield* options.settings;
        const minutes = settings.simulatorIdleMinutes;
        // Manual Stop idle tracks inactivity even while automatic cleanup is off.
        const since =
          !manual && minutes !== null && row.stopAt === null
            ? checkedAt
            : (row.idleSince ?? checkedAt);
        const level =
          !manual && minutes && settings.simulatorMemoryPressure ? yield* host.pressure : null;
        let ready = yield* options.current;
        if (
          (!ready?.listAgentSessions || !ready.releaseAgentSession) &&
          (ready || host.inspectOffline)
        ) {
          const offline = ready
            ? yield* host.inspect(ready, row.deviceId)
            : yield* host.inspectOffline!(row.deviceId);
          if (!offline) return null;
          if (offline.bootId !== row.bootId) {
            if (rows.get(id) === row) yield* update(id);
            return null;
          }
          if (row.keepRunning || peers.get(id)?.size || offline.busy) return null;
          if ((reconnectUntil.get(id) ?? 0) > (yield* Clock.currentTimeMillis)) return null;
          const wakeKey = `${id}:${row.bootId}`;
          if (!manual && wakeFailedBoots.has(wakeKey)) {
            return "reschedule" as const;
          }
          const offlineStopAt = minutes === null ? null : deadline(minutes, level, since);
          if (
            !manual &&
            (offlineStopAt === null || (yield* Clock.currentTimeMillis) < offlineStopAt)
          ) {
            if (unchanged()) yield* update(id, { ...row, idleSince: since, stopAt: offlineStopAt });
            return "reschedule" as const;
          }
          if (!unchanged()) return null;
          // Only wake local readiness once the idle deadline has elapsed (or manual stop was requested).
          if (
            options.ensureReady &&
            settings.enableDeviceSupport &&
            settings.enableAgentDeviceAccess &&
            (manual || (!row.keepRunning && minutes !== null))
          ) {
            ready = yield* options.ensureReady;
            if (!ready?.listAgentSessions || !ready.releaseAgentSession) {
              if (!manual) {
                wakeFailedBoots.add(wakeKey);
                if (unchanged() && row.stopAt !== null) {
                  yield* update(id, { ...row, stopAt: null });
                }
              }
              return "reschedule" as const;
            }
            wakeFailedBoots.delete(wakeKey);
          }
        }
        if (!ready?.listAgentSessions || !ready.releaseAgentSession || !unchanged()) return null;
        const daemon = yield* ready.listAgentSessions;
        const info = yield* host.inspect(ready, row.deviceId);
        if (!info) return null;
        if (info.bootId !== row.bootId) {
          if (rows.get(id) === row) yield* update(id);
          return null;
        }
        if (row.keepRunning || peers.get(id)?.size || info.busy) return null;
        if ((reconnectUntil.get(id) ?? 0) > (yield* Clock.currentTimeMillis)) return null;
        // Daemon close is keyed only by name. A claim on another device is unsafe to release.
        for (const session of daemon) {
          if (!session.deviceId) return null;
          const claimIndex = claims.findIndex((claim) => claim.name === session.name);
          if (session.deviceId.toUpperCase() === id) {
            if (claimIndex < released.length) return null;
          } else if (claimIndex !== -1) return null;
        }
        for (const owner of owners) if (!(yield* host.threadIdle(owner, since))) return null;
        const current = localSessions(yield* options.state);
        const fresh = yield* options.settings;
        if (
          !unchanged() ||
          current.length !== sessions.length ||
          current.some((s) => !sessions.includes(s)) ||
          !fresh.enableDeviceSupport ||
          !fresh.enableAgentDeviceAccess
        )
          return null;
        // A settings change queues a fresh sweep that needs the original idle start.
        if (
          !manual &&
          (fresh.simulatorIdleMinutes !== minutes ||
            fresh.simulatorMemoryPressure !== settings.simulatorMemoryPressure)
        )
          return "reschedule" as const;
        const stopAt = minutes === null ? null : deadline(minutes, level, since);
        if (!manual && (stopAt === null || (yield* Clock.currentTimeMillis) < stopAt)) {
          if (unchanged()) yield* update(id, { ...row, idleSince: since, stopAt });
          return "reschedule" as const;
        }
        return { ready, release: ready.releaseAgentSession, since, level };
      });

      const initial = yield* validate;
      if (initial === "reschedule") return;
      if (!initial) return yield* reset(id, row);
      const done = yield* Deferred.make<void>();
      if (!unchanged()) return;
      let stopped = false;
      yield* Effect.acquireUseRelease(
        Effect.sync(() => stopping.set(id, done)),
        () =>
          Effect.gen(function* () {
            for (;;) {
              const valid = yield* validate;
              if (valid === "reschedule") return;
              if (
                !valid ||
                valid.ready.agentDaemonPid !== initial.ready.agentDaemonPid ||
                !unchanged()
              )
                return yield* reset(id, row);
              const next = claims[released.length];
              if (!next) {
                yield* options.shutdown(valid.ready, row.deviceId).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      stopped = true;
                    }),
                  ),
                  Effect.uninterruptible,
                );
                yield* Effect.logInfo("Stopped idle iOS simulator", {
                  manual,
                  memoryPressureLevel: valid.level,
                  idleMs: (yield* Clock.currentTimeMillis) - valid.since,
                });
                return;
              }
              yield* valid.release(next.name, row.deviceId).pipe(
                Effect.tap(() => Effect.sync(() => released.push(next.session))),
                Effect.uninterruptible,
              );
            }
          }),
        () =>
          Effect.gen(function* () {
            // A cancelled shutdown cannot restore released claims. Still protect a resumed owner.
            if (released.length && rows.get(id)?.bootId === row.bootId)
              releasedOwners.set(id, owners);
            if (stopped || released.length) yield* options.retire(stopped ? sessions : released);
            stopping.delete(id);
            yield* Deferred.succeed(done, undefined);
          }),
      );
    },
    (effect, row, _manual) => effect.pipe(Effect.tapError(() => reset(row.deviceId, row))),
  );

  const sweep = sweeping.withPermit(
    Effect.suspend(() =>
      Effect.forEach(
        [...rows.values()],
        (row) =>
          check(row, false).pipe(
            Effect.catch(() =>
              Effect.logWarning("Could not check idle simulator", { deviceId: row.deviceId }),
            ),
          ),
        { discard: true },
      ),
    ),
  );
  const control = Effect.fn("SimulatorCleanup.control")(function* (input: SimulatorCleanupInput) {
    const id = input.deviceId.toUpperCase();
    if (input.action === "stopIdle") {
      return yield* sweeping.withPermit(
        Effect.suspend(() => {
          const current = rows.get(id);
          return current?.bootId === input.bootId &&
            !current.keepRunning &&
            current.idleSince !== null &&
            current.idleSince === input.idleSince
            ? check(current, true)
            : Effect.void;
        }),
      );
    }
    const row = rows.get(id);
    if (!row || row.bootId !== input.bootId) return;
    const next = { ...row, keepRunning: input.action === "keep", idleSince: null, stopAt: null };
    yield* update(id, next);
    if (input.action === "allow") yield* sweeping.withPermit(check(next, false));
  });
  return {
    get generation() {
      return generation;
    },
    boot,
    peer,
    retainOwner: (claim: DeviceSession) =>
      Effect.suspend(() => {
        const id = claim.deviceId.toUpperCase();
        if (claim.hostId !== LOCAL_DEVICE_HOST_ID || claim.platform !== "ios" || !rows.has(id))
          return Effect.void;
        const owners = releasedOwners.get(id) ?? new Set<ThreadId>();
        owners.add(claim.threadId);
        releasedOwners.set(id, owners);
        return reset(id);
      }),
    beforeOpen: Effect.fn("SimulatorCleanup.beforeOpen")(function* (id: string) {
      yield* reset(id);
      const pending = stopping.get(id.toUpperCase());
      if (pending) yield* Deferred.await(pending);
    }),
    view,
    reset,
    control,
    sweep,
    disableAutoStop: Effect.suspend(() => {
      let changed = false;
      for (const [id, row] of rows) {
        // Replace even undated rows so a pending first sweep cannot arm an old deadline.
        rows.set(id, { ...row, stopAt: null });
        if (row.stopAt !== null) changed = true;
      }
      return changed ? options.publish([...rows.values()]) : Effect.void;
    }),
    forget: (id: string) => update(id.toUpperCase()),
    clear: () =>
      Effect.suspend(() => {
        generation++;
        const hadRows = rows.size > 0;
        rows.clear();
        releasedOwners.clear();
        peers.clear();
        reconnectUntil.clear();
        wakeFailedBoots.clear();
        if (!hadRows && !persistedNonEmpty) return Effect.void;
        const save = persistOwnership();
        return hadRows ? save.pipe(Effect.andThen(publishCurrent)) : save;
      }),
  };
});
