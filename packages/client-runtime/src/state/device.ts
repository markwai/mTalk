import {
  SIMULATOR_IDLE_MINUTES,
  type DeviceServiceState,
  type DeviceSession,
  type DeviceToolVersions,
  WS_METHODS,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

export function createDeviceEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  const concurrency = {
    mode: "serial" as const,
    key: ({ environmentId }: { environmentId: string }) => environmentId,
  };
  // Starting an Expo Simulator can take minutes; it must not hold up powering off
  // another device or turning device support off, so each device opens in its
  // own lane. Every Expo start opens the same catalog device, so the thread is
  // part of the lane too.
  const openConcurrency = {
    mode: "serial" as const,
    key: ({
      environmentId,
      input,
    }: {
      environmentId: string;
      input: {
        readonly threadId: string;
        readonly hostId?: string | undefined;
        readonly deviceId: string;
      };
    }) =>
      JSON.stringify([environmentId, "open", input.threadId, input.hostId ?? null, input.deviceId]),
  };
  return {
    state: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:device:state",
      tag: WS_METHODS.subscribeDeviceState,
      idleTtlMs: 30_000,
    }),
    configure: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:configure",
      tag: WS_METHODS.deviceConfigure,
      scheduler,
      concurrency,
    }),
    testHost: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:test-host",
      tag: WS_METHODS.deviceTestHost,
    }),
    easAccount: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:eas-account",
      tag: WS_METHODS.deviceEasAccount,
    }),
    list: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:list",
      tag: WS_METHODS.deviceList,
      scheduler,
      concurrency,
    }),
    open: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:open",
      tag: WS_METHODS.deviceOpen,
      scheduler,
      concurrency: openConcurrency,
    }),
    close: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:close",
      tag: WS_METHODS.deviceClose,
      scheduler,
      concurrency,
    }),
    // Keep running must reach the host even while a listing or tool update is pending.
    simulatorCleanup: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:simulator-cleanup",
      tag: WS_METHODS.simulatorCleanup,
    }),
    shutdown: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:shutdown",
      tag: WS_METHODS.deviceShutdown,
      scheduler,
      concurrency,
    }),
    detail: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:detail",
      tag: WS_METHODS.deviceDetail,
      scheduler,
      concurrency,
    }),
    action: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:device:action",
      tag: WS_METHODS.deviceAction,
      scheduler,
      concurrency,
    }),
  };
}

export function simulatorControls(
  mac: string,
  state: DeviceServiceState | null,
  m: M,
  minutes: number | null,
) {
  const devices = state?.simulatorCleanup ?? [];
  return {
    description: m(
      msg`Only iOS simulators started by agents on ${{ mac }}. Shutting down preserves installed apps and data.`,
    ),
    timeout: m(msg("Stop after")),
    intervals: SIMULATOR_IDLE_MINUTES.map((minutes) => ({
      minutes,
      label: m(msg`${{ minutes }} min`),
    })),
    pressure: m(msg("Clean up sooner under memory pressure")),
    pressureHelp: m(
      msg("Stop after 5 idle minutes when memory is low, or as soon as idle when it’s critical."),
    ),
    stop: m(msg("Stop idle")),
    keep: m(msg("Keep running")),
    devices: devices.map(({ deviceId, bootId, name, idleSince, stopAt, keepRunning }) => ({
      deviceId,
      name: devices.some((other) => other.name === name && other.deviceId !== deviceId)
        ? `${name} · ${deviceId.slice(0, 8)}`
        : name,
      status: keepRunning
        ? m(msg("Kept running"))
        : idleSince === null
          ? m(msg("In use"))
          : stopAt === null || minutes === null
            ? m(msg("Idle"))
            : m(
                msg`Stops at ${{ time: new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(stopAt) }}`,
              ),
      toggle: keepRunning ? m(msg("Allow cleanup")) : m(msg("Keep running")),
      hold: { deviceId, bootId, action: keepRunning ? ("allow" as const) : ("keep" as const) },
      stop:
        !keepRunning && idleSince !== null
          ? { deviceId, bootId, idleSince, action: "stopIdle" as const }
          : null,
    })),
  };
}

/** Other threads holding an open session on the same host and device. */
export function otherThreadDeviceSessions(
  sessions: ReadonlyArray<DeviceSession>,
  target: Pick<DeviceSession, "threadId" | "hostId" | "deviceId">,
): ReadonlyArray<DeviceSession> {
  return sessions.filter(
    (session) =>
      session.threadId !== target.threadId &&
      session.hostId === target.hostId &&
      session.deviceId === target.deviceId,
  );
}

export function deviceToolVersionLabels(
  tools: DeviceToolVersions | undefined,
  resolve: M = mFallback,
) {
  if (!tools) return [resolve(msg("Device tool versions have not been checked."))];
  return (
    [
      [resolve(msg("Device hub")), tools.hub],
      [resolve(msg("Agent tools")), tools.agent],
    ] as const
  ).map(([name, tool]) => {
    const installed = tool.installedVersions.length
      ? tool.installedVersions.join(", ")
      : resolve(msg({ context: "no installed versions" })`none`);
    return tool.runningVersion
      ? resolve(
          msg`${{ name }}: installed ${{ installed }}; required ${{ required: tool.requiredVersion }}; running ${{ running: tool.runningVersion }}.`,
        )
      : resolve(
          msg`${{ name }}: installed ${{ installed }}; required ${{ required: tool.requiredVersion }}.`,
        );
  });
}

export function deviceToolUpdatePolicy(
  tools: DeviceToolVersions | undefined,
  resolve: M = mFallback,
) {
  if (!tools)
    return resolve(msg("Versions have not been checked. Reconnect the host and check versions."));
  const outdated = [tools.hub, tools.agent].filter(
    (tool) =>
      tool.installedVersions.length > 0 && !tool.installedVersions.includes(tool.requiredVersion),
  );
  return outdated.length > 0
    ? resolve(
        msg(
          "Update pending. Required tools will install automatically when next used. The host needs network access; an older install is not used as a fallback.",
        ),
      )
    : resolve(
        msg(
          "Required tools are installed automatically when needed. Checking versions does not install or start anything.",
        ),
      );
}
export const deviceToolUpdateOwnership = msg(
  "This environment's T3 server chooses device tool versions for itself and its SSH hosts. Update that server to receive newer tool versions; updating only your browser or mobile app does not update a remote server.",
);
