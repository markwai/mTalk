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
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import type { DeviceReadiness } from "../device/DeviceService.ts";
import { threadHasQueuedTurnStart } from "../orchestration-v2/ThreadSettlementService.ts";
import type { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";

type Row = NonNullable<DeviceServiceState["simulatorCleanup"]>[number];
export interface CleanupHost {
  readonly pressure: Effect.Effect<number | null>;
  readonly threadIdle: (id: ThreadId, since: number | null) => Effect.Effect<boolean>;
  readonly inspect: (
    ready: DeviceReadiness,
    deviceId: string,
  ) => Effect.Effect<{ bootId: string; busy: boolean } | null>;
}

// Look only at simulator and development tools. A new launchd_sim for the same UDID
// is a different boot, even when it appears between two successive device listings.
export const inspectSimulator = Effect.fn("SimulatorCleanup.inspect")(function* (
  ready: DeviceReadiness,
  deviceId: string,
) {
  const ids = yield* ready.run(
    "/usr/bin/pgrep",
    ["-x", "launchd_sim|xcodebuild|Xcode|Simulator|simctl|xctest|debugserver|lldb|maestro"],
    { timeoutMs: 3000 },
  );
  if (ids.code !== 0 || !/^\d+(\s+\d+)*$/.test(ids.stdout.trim())) return null;
  const processes = yield* ready.run(
    "/bin/ps",
    ["-ww", "-p", ids.stdout.trim().split(/\s+/).join(","), "-o", "pid=,ppid=,lstart=,args="],
    { timeoutMs: 3000 },
  );
  if (processes.code !== 0) return null;
  let bootId: string | undefined;
  let busy = false;
  for (const line of processes.stdout.trim().split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.+)$/.exec(line);
    if (!match) return null;
    const [, pid, parent, start, command] = match;
    if (!command) return null;
    if (command.startsWith("launchd_sim ")) {
      if (command.endsWith("/" + deviceId + "/data/var/run/launchd_bootstrap.plist")) {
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
    const simctl = /(?:^|\/)simctl \S+ ([a-f\d-]{36})(?:\s|$)/i.exec(command);
    const destinations = [...command.matchAll(/ -destination (?!-)(.*?)(?= -|$)/g)];
    if (simctl?.[1] && simctl[1].toUpperCase() !== deviceId.toUpperCase()) continue;
    if (
      destinations.length &&
      destinations.every(([arg]) => {
        const target = /\bid=([a-f\d-]{36})\b/i.exec(arg)?.[1];
        return target && target.toUpperCase() !== deviceId.toUpperCase();
      })
    )
      continue;
    busy = true;
  }
  return bootId ? { bootId, busy } : null;
});

export function cleanupHost(
  projections: ProjectionStoreV2["Service"],
  pressure: CleanupHost["pressure"],
): CleanupHost {
  return {
    pressure,
    inspect: inspectSimulator,
    threadIdle: Effect.fn("SimulatorCleanup.threadIdle")(
      function* (id, since) {
        const thread = yield* projections.getThreadShell(id);
        const now = yield* Clock.currentTimeMillis;
        return (
          thread !== null &&
          thread.activeRunId === null &&
          thread.activityRunStatus == null &&
          !threadHasQueuedTurnStart(thread, now) &&
          !thread.pendingGuestMessageCount &&
          (since === null || (thread.latestRunCompletedAt?.epochMilliseconds ?? 0) <= since) &&
          thread.pendingRuntimeRequest === null &&
          !thread.runningSubagentCount &&
          !backgroundWorkHoldsCompletion(
            (thread.pendingBackgroundTasks ?? []).filter((task) => !isPullRequestWatchTask(task)),
          )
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
  opening: (id: string) => boolean;
  lock: Semaphore.Semaphore;
  sessionName: (session: DeviceSession) => Effect.Effect<string>;
  shutdown: (
    ready: DeviceReadiness,
    deviceId: string,
    sessions: ReadonlyArray<DeviceSession>,
  ) => Effect.Effect<void, DeviceError>;
}) {
  const { host } = options;
  const rows = new Map<string, Row>();
  const viewers = new Map<string, number>();
  const sweeping = yield* Semaphore.make(1);
  const update = (id: string, row?: Row) =>
    Effect.suspend(() => {
      const prior = rows.get(id);
      if (
        prior?.bootId === row?.bootId &&
        prior?.keepRunning === row?.keepRunning &&
        prior?.idleSince === row?.idleSince &&
        prior?.stopAt === row?.stopAt
      )
        return Effect.void;
      if (row) rows.set(id, row);
      else rows.delete(id);
      return options.publish([...rows.values()]);
    });
  const reset = (id: string) =>
    Effect.suspend(() => {
      const row = rows.get(id);
      return row ? update(id, { ...row, idleSince: null, stopAt: null }) : Effect.void;
    });
  const view = (deviceId: string) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        viewers.set(deviceId, (viewers.get(deviceId) ?? 0) + 1);
        yield* reset(deviceId);
      }),
      () =>
        Effect.sync(() => {
          const remaining = (viewers.get(deviceId) ?? 1) - 1;
          if (remaining) viewers.set(deviceId, remaining);
          else viewers.delete(deviceId);
        }),
    );

  // The hub treats "already booted" as success. Only a successful, non-idempotent
  // simctl boot gives this process authority over the resulting boot.
  const boot = Effect.fn("SimulatorCleanup.boot")(function* (
    ready: DeviceReadiness,
    device: DeviceSummary,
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
    if (info)
      yield* update(device.id, {
        deviceId: device.id,
        name: device.name,
        bootId: info.bootId,
        keepRunning: false,
        idleSince: null,
        stopAt: null,
      });
    yield* ready.devices.attach(device);
    return true;
  });

  const idle = Effect.fn("SimulatorCleanup.idle")(function* (row: Row, ready: DeviceReadiness) {
    const id = row.deviceId;
    if (
      !host ||
      !ready.listAgentSessions ||
      !ready.releaseAgentSession ||
      viewers.has(id) ||
      options.opening(id)
    )
      return null;
    const sessions = (yield* options.state).sessions.filter(
      (s) => s.hostId === LOCAL_DEVICE_HOST_ID && s.deviceId === id,
    );
    const names = new Set(yield* Effect.forEach(sessions, options.sessionName));
    const daemon = yield* ready.listAgentSessions;
    if (daemon.some((s) => !s.deviceId || (s.deviceId === id && !names.has(s.name)))) return null;
    const info = yield* host.inspect(ready, id);
    if (!info || info.bootId !== row.bootId) {
      if (rows.get(id) === row) yield* update(id);
      return null;
    }
    if (info.busy) return null;
    for (const session of sessions)
      if (!(yield* host.threadIdle(session.threadId, row.idleSince))) return null;
    if (viewers.has(id) || options.opening(id) || rows.get(id) !== row) return null;
    return sessions;
  });

  const deadline = (minutes: number, level: number | null, since: number) =>
    since + (level === 4 ? 0 : level === 2 ? 5 : minutes) * 60_000;

  const check = Effect.fn("SimulatorCleanup.check")(
    function* (row: Row, manual = false) {
      const id = row.deviceId;
      if (!host || rows.get(id) !== row) return;
      const ready = yield* options.current;
      if (!ready) return yield* reset(id);
      const sessions = yield* idle(row, ready);
      if (!sessions || row.keepRunning) return yield* reset(id);
      const settings = yield* options.settings;
      if (!settings.enableDeviceSupport || !settings.enableAgentDeviceAccess)
        return yield* update(id);
      const minutes = settings.simulatorIdleMinutes;
      const level = minutes && settings.simulatorMemoryPressure ? yield* host.pressure : null;
      const now = yield* Clock.currentTimeMillis;
      const idleSince = row.idleSince ?? now;
      const stopAt = minutes === null ? null : deadline(minutes, level, idleSince);
      if (rows.get(id) !== row || viewers.has(id) || options.opening(id)) return;
      if (!manual && (stopAt === null || now < stopAt))
        return yield* update(id, { ...row, idleSince, stopAt });
      yield* options.lock.withPermit(
        Effect.gen(function* () {
          if (rows.get(id) !== row) return;
          const current = yield* options.current;
          if (!current?.releaseAgentSession) return yield* reset(id);
          const latest = yield* idle(row, current);
          if (
            !latest ||
            latest.length !== sessions.length ||
            latest.some((s) => !sessions.includes(s))
          )
            return yield* reset(id);
          const stillDue = Effect.gen(function* () {
            const fresh = yield* options.settings;
            if (!fresh.enableDeviceSupport || !fresh.enableAgentDeviceAccess) return false;
            if (!manual) {
              if (!fresh.simulatorIdleMinutes) return false;
              const pressure = fresh.simulatorMemoryPressure ? yield* host.pressure : null;
              if (
                (yield* Clock.currentTimeMillis) <
                deadline(fresh.simulatorIdleMinutes, pressure, idleSince)
              )
                return false;
            }
            return rows.get(id) === row && !viewers.has(id) && !options.opening(id);
          });
          if (!(yield* stillDue)) return;
          for (const session of latest) {
            const name = yield* options.sessionName(session);
            if (
              rows.get(id) !== row ||
              viewers.has(id) ||
              options.opening(id) ||
              !(yield* host.threadIdle(session.threadId, row.idleSince))
            )
              return yield* reset(id);
            yield* current.releaseAgentSession(name, id);
          }
          // A session release can take seconds. Revalidate the boot and every user after it.
          const final = yield* idle(row, current);
          if (
            !final ||
            final.length !== latest.length ||
            final.some((s) => !latest.includes(s)) ||
            !(yield* stillDue)
          )
            return yield* reset(id);
          yield* options.shutdown(current, id, latest);
        }),
      );
    },
    (effect, row) => effect.pipe(Effect.tapError(() => reset(row.deviceId))),
  );

  const sweep = sweeping.withPermit(
    Effect.suspend(() =>
      Effect.forEach(
        [...rows.values()],
        (row) =>
          check(row).pipe(
            Effect.catch(() =>
              Effect.logWarning("Could not check idle simulator", { deviceId: row.deviceId }),
            ),
          ),
        { discard: true },
      ),
    ),
  );
  const control = Effect.fn("SimulatorCleanup.control")(function* (input: SimulatorCleanupInput) {
    const row = rows.get(input.deviceId);
    if (!row || row.bootId !== input.bootId) return;
    if (input.action === "stopIdle") {
      if (!row.keepRunning && row.idleSince !== null && row.idleSince === input.idleSince)
        yield* check(row, true);
      return;
    }
    yield* update(row.deviceId, {
      ...row,
      keepRunning: input.action === "keep",
      idleSince: null,
      stopAt: null,
    });
  });
  return {
    boot,
    view,
    reset,
    control,
    sweep,
    forget: (id: string) => update(id),
    clear: () =>
      Effect.suspend(() => {
        rows.clear();
        return options.publish([]);
      }),
  };
});
