import { describe, expect, it } from "@effect/vitest";
import {
  DeviceId,
  DeviceOperationError,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  LOCAL_DEVICE_HOST_ID,
  ThreadId,
  type DeviceSummary,
  type ServerSettings as Settings,
  type SshDeviceHostConfig,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import { NodeRuntimeUnavailableError } from "@t3tools/shared/nodeRuntime";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  type CleanupHost,
  cleanupHost,
  inspectSimulator,
  makeFileSimulatorOwnershipStore,
  type PersistedSimulatorOwnership,
} from "../mtalk/simulatorCleanup.ts";
import * as DeviceService from "./DeviceService.ts";
import {
  agentDeviceSession,
  listAgentDeviceSessions,
  releaseAgentDeviceSession,
} from "./AgentDeviceTarget.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const pngChunk = (type: string, length: number) => {
  const chunk = new Uint8Array(12 + length);
  new DataView(chunk.buffer).setUint32(0, length);
  chunk.set(new TextEncoder().encode(type), 4);
  return chunk;
};
const minimalPng = Uint8Array.from([
  137,
  80,
  78,
  71,
  13,
  10,
  26,
  10,
  ...pngChunk("IHDR", 13),
  ...pngChunk("IEND", 0),
]);

// regression: #30629 hosts with only Platform-Tools listed no connected phones
it.effect.each([{ emulatorTooling: false, adbFails: false }])(
  "lists adb-attached physical devices when the hub cannot run avdmanager (emulator tooling: $emulatorTooling, adb fails: $adbFails)",
  ({ emulatorTooling, adbFails }) =>
    Effect.gen(function* () {
      // expo-device-hub returns no Android devices at all once `avdmanager list avd` fails.
      const commands: Array<string> = [];
      const operations = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                simulators: [],
                emulators: [],
                errors: [
                  {
                    id: "avd",
                    message: "[android-utils] Failed to run `avdmanager list avd`:",
                    error:
                      "Error: Command failed: avdmanager list avd\nThe operation couldn’t be completed. Unable to locate a Java Runtime.",
                  },
                ],
              }),
            ),
          ),
        ),
        run: (command, args) =>
          Effect.sync(() => {
            commands.push(command);
            return command === "adb" && args.includes("devices")
              ? {
                  code: adbFails ? 1 : 0,
                  stdout:
                    "List of devices attached\nR52T10ABCDE            device usb:1-1 product:gts9wifi model:SM_X710 device:gts9wifi transport_id:1\n\n",
                  stderr: "",
                }
              : command === "adb" && args.includes("getprop")
                ? {
                    code: 0,
                    stdout:
                      "[ro.product.manufacturer]: [samsung]\n[ro.product.model]: [SM-X710]\n[ro.build.version.release]: [15]\n",
                    stderr: "",
                  }
                : { code: 0, stdout: "", stderr: "" };
          }),
        platformAvailable: (platform) => Effect.succeed(platform === "android"),
        avdsAvailable: Effect.succeed(emulatorTooling),
      });
      const listed = yield* operations.list;
      expect(commands.includes("emulator")).toBe(emulatorTooling);
      if (adbFails) {
        expect(listed.devices).toEqual([]);
        expect(listed.androidDiscoveryIncomplete).toBe(true);
        expect(listed.detail).toBe("Could not list Android devices (adb devices -l).");
        return;
      }
      expect(listed.devices).toContainEqual(
        expect.objectContaining({
          id: "R52T10ABCDE",
          platform: "android",
          booted: true,
          physical: true,
        }),
      );
      // Without emulator tooling, the failed avdmanager probe is noise.
      if (!emulatorTooling) expect(listed.detail).toBeUndefined();
    }),
);

const fixture = Effect.fn("fixture")(function* (
  onBoot: Effect.Effect<void> = Effect.void,
  bootError?:
    | string
    | { error?: string; serial?: string; errors?: Array<{ message: string; error?: string }> },
  failListAfterShutdown = false,
  runtimeFailure?:
    | NodeRuntimeUnavailableError
    | DeviceHost.DeviceHostError
    | DeviceHost.AgentDeviceStartError,
  inspectError = false,
  installTool?: Parameters<typeof DeviceService.makeWithHosts>[3],
  options: {
    readonly cleanup?: Parameters<typeof DeviceService.makeWithHosts>[5];
    readonly remoteHostId?: string | undefined;
    readonly processes?: () => string;
    readonly hubs?: () => ReadonlyArray<string>;
    readonly processStatus?: (command: string) => number;
    readonly endsDevices?: boolean;
    readonly routesStreams?: boolean;
    readonly onClose?: Effect.Effect<"ok" | "missing" | "reject" | "http_error" | "malformed">;
    readonly onPlatformAvailability?: Effect.Effect<void>;
    readonly daemonSessions?: ReadonlyArray<{
      readonly name: string;
      readonly id?: string;
      readonly device_udid?: string;
    }>;
    readonly launchers?: DeviceService.AgentDeviceLaunchers;
    readonly initialSettings?: Partial<Settings>;
  } = {},
) {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.provide(ServerSettings.layerTest(options.initialSettings)),
  );
  const updateSettings = settings.updateSettings;
  const starts: string[] = [];
  const agentStarts: string[] = [];
  const agentStops: string[] = [];
  const requests: string[] = [];
  const closedSessions: unknown[] = [];
  const devices: Array<Omit<DeviceSummary, "hostId">> = [];
  const discoveryErrors = yield* Ref.make<Array<{ message: string; error?: string }>>([]);
  const androidAvailable = yield* Ref.make(true);
  const iosAvailable = yield* Ref.make(true);
  const encoderResult = yield* Ref.make({ code: 0, stdout: " V....D libx264", stderr: "" });
  const screenshotBody = yield* Ref.make(minimalPng);
  const listing = {
    hangs: false,
    requested: yield* Deferred.make<void>(),
    afterNextResult: undefined as Effect.Effect<void> | undefined,
  };
  let booted = false;
  let shutDown = false;
  const connection = {
    online: true,
    kind: "local" as "local" | "ssh",
    failShutdown: false,
    shutdownDelay: undefined as Duration.Input | undefined,
    adbDevices: undefined as { code: number; stdout: string; stderr: string } | undefined,
  };
  const shutdownRequested = yield* Deferred.make<void>();
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request.url);
      if (request.url === "http://agent.test/rpc") {
        if (request.body._tag !== "Uint8Array") throw new Error("Missing close body");
        const body = decodeJson(new TextDecoder().decode(request.body.body)) as {
          readonly params?: { readonly command?: string };
        };
        expect(request.headers.authorization).toBe("Bearer test");
        if (body.params?.command === "session_list") {
          return HttpClientResponse.fromWeb(
            request,
            Response.json({
              result: { ok: true, data: { sessions: options.daemonSessions ?? [] } },
            }),
          );
        }
        closedSessions.push(body);
        const outcome = yield* options.onClose ?? Effect.succeed("ok");
        return HttpClientResponse.fromWeb(
          request,
          outcome === "missing"
            ? Response.json(
                {
                  error: {
                    code: -32000,
                    message: "No active session",
                    data: { code: "SESSION_NOT_FOUND" },
                  },
                },
                { status: 404 },
              )
            : outcome === "http_error"
              ? new Response("Offline", { status: 503 })
              : outcome === "malformed"
                ? new Response("not JSON")
                : Response.json(
                    outcome === "ok"
                      ? { result: { ok: true } }
                      : { error: { code: -32000, message: "offline" } },
                  ),
        );
      }
      if (request.url.includes("/api/screenshot")) {
        return HttpClientResponse.fromWeb(request, new Response(yield* Ref.get(screenshotBody)));
      }
      if (request.url.endsWith("/shutdown")) {
        yield* Deferred.succeed(shutdownRequested, undefined);
        if (connection.shutdownDelay !== undefined) yield* Effect.sleep(connection.shutdownDelay);
        if (connection.failShutdown)
          return HttpClientResponse.fromWeb(request, Response.json({ ok: false }));
        shutDown = true;
        booted = false;
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }
      if (shutDown && failListAfterShutdown) {
        return HttpClientResponse.fromWeb(request, new Response("Discovery busy", { status: 503 }));
      }
      if (request.url.endsWith("/boot")) {
        yield* onBoot;
        booted = true;
        const ios = options.cleanup && devices.find((device) => device.platform === "ios");
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            bootError
              ? { ok: false, ...(typeof bootError === "string" ? { error: bootError } : bootError) }
              : ios
                ? { ok: true, id: ios.id }
                : { ok: true, serial: "emulator-5554" },
          ),
        );
      }
      if (request.url.endsWith("/grid/api/start")) {
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }
      if (request.url.includes("/vendor/serve-emu/health")) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ ok: true, status: "streaming" }),
        );
      }
      if (listing.hangs) {
        return yield* Deferred.succeed(listing.requested, undefined).pipe(
          Effect.andThen(Effect.never),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          errors: yield* Ref.get(discoveryErrors),
          simulators: devices.filter((device) => device.platform === "ios"),
          emulators: [
            ...devices.filter((device) => device.platform === "android"),
            ...(booted
              ? [
                  {
                    id: "emulator-5554",
                    name: "Pixel_API_35",
                    platform: "android",
                    version: "Android 15",
                    booted: true,
                    physical: false,
                  },
                ]
              : []),
          ],
        }),
      );
    }),
  );
  const run = (command: string, args: ReadonlyArray<string>) =>
    command === "/usr/bin/xcrun" && options.cleanup
      ? Effect.gen(function* () {
          yield* onBoot;
          const code = options.processStatus?.(command) ?? 0;
          if (code) return { code, stdout: "", stderr: "already booted" };
          const index = devices.findIndex((d) => d.id === args[2]);
          const device = devices[index];
          if (device) devices[index] = { ...device, booted: true };
          return { code: 0, stdout: "", stderr: "" };
        })
      : command === "/usr/bin/pgrep"
        ? Effect.sync(() => {
            if (args[0] === "-fl") {
              const pattern = new RegExp(args[1]!);
              const stdout = (options.hubs?.() ?? [])
                .filter((line) => pattern.test(line))
                .join("\n");
              const code = options.processStatus?.("pgrep -fl") || (stdout ? 0 : 1);
              return { code, stdout, stderr: "" };
            }
            return { code: options.processStatus?.(command) ?? 0, stdout: "123", stderr: "" };
          })
        : command === "/usr/bin/env" && args[0] === "LC_ALL=C" && args[1] === "/bin/ps"
          ? Effect.sync(() => ({
              code: options.processStatus?.("/bin/ps") ?? 0,
              stdout: options.processes?.() ?? "",
              stderr: "",
            }))
          : command === "emulator"
            ? Effect.succeed({ code: 0, stdout: "Pixel_API_35\n", stderr: "" })
            : command === "adb" && args.join(" ") === "devices"
              ? Effect.sync(
                  () =>
                    connection.adbDevices ?? {
                      code: 0,
                      stdout: `List of devices attached\n${booted ? "emulator-5554\tdevice\n" : ""}`,
                      stderr: "",
                    },
                )
              : command === "adb" && args.includes("sys.boot_completed")
                ? Effect.succeed({ code: 0, stdout: "1\n", stderr: "" })
                : Ref.get(encoderResult);
  const hubDevices = makeDeviceHubOperations({
    hostId: LOCAL_DEVICE_HOST_ID,
    origin: "http://device.test",
    http,
    run,
    platformAvailable: (platform) => Ref.get(platform === "ios" ? iosAvailable : androidAvailable),
  });
  const ready: DeviceHost.DeviceHostReady = {
    ...(options.cleanup ? { hubPid: 410, agentDaemonPid: 222 } : {}),
    nodePath: process.execPath,
    hub: { origin: "http://device.test" },
    devices: {
      ...hubDevices,
      list: hubDevices.list.pipe(
        Effect.tap(() => {
          const afterResult = listing.afterNextResult;
          listing.afterNextResult = undefined;
          return afterResult ?? Effect.void;
        }),
      ),
      ...(options.endsDevices ? { endsDevices: true } : {}),
    },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run,
    ...(options.routesStreams ? { upstream: () => Effect.succeed(null) } : {}),
  };
  const host: DeviceHost.DeviceHost["Service"] = {
    ...(inspectError
      ? {
          inspect: Effect.fail(
            new DeviceHost.DeviceHostError({
              hostId: LOCAL_DEVICE_HOST_ID,
              step: "probe",
              cause: new Error("offline"),
            }),
          ),
        }
      : {}),
    id: LOCAL_DEVICE_HOST_ID,
    label: "This machine",
    summary: Effect.sync(() => ({
      id: LOCAL_DEVICE_HOST_ID,
      kind: connection.kind,
      label: "Test server",
      platforms: [
        { platform: "android", available: true },
        { platform: "ios", available: true },
      ],
      hubInstalled: true,
      agentDeviceInstalled: false,
    })),
    platformAvailability: (platform) =>
      (options.onPlatformAvailability ?? Effect.void).pipe(
        Effect.as({ platform, available: true }),
      ),
    ensureReady: (onPhase) =>
      Effect.gen(function* () {
        if (runtimeFailure && runtimeFailure._tag !== "AgentDeviceStartError")
          return yield* runtimeFailure;
        starts.push("start");
        yield* onPhase("installing", "Updating device hub from 0.9.0 to 0.10.1…");
        return ready;
      }),
    ensureAgentReady: (onPhase) =>
      Effect.gen(function* () {
        if (runtimeFailure) return yield* runtimeFailure;
        agentStarts.push("start");
        yield* onPhase("starting");
        return {
          ...ready,
          agentDevice: { baseUrl: "http://agent.test", token: "test", entryPath: "/agent" },
        };
      }),
    current: Effect.sync(() =>
      connection.online
        ? {
            ...ready,
            ...(agentStarts.length > agentStops.length
              ? {
                  releaseAgentSession: releaseAgentDeviceSession(http, {
                    baseUrl: "http://agent.test",
                    token: "test",
                  }),
                  listAgentSessions: listAgentDeviceSessions(http, {
                    baseUrl: "http://agent.test",
                    token: "test",
                  }),
                }
              : {}),
          }
        : null,
    ),
    stopAgent: Effect.sync(() => {
      agentStops.push("stop");
    }),
    stop: Effect.sync(() => {
      starts.push("stop");
    }),
  };
  const hosts = new Map([[host.id, host]]);
  const id = options.remoteHostId;
  if (id) {
    hosts.set(id, {
      ...host,
      id,
      summary: host.summary.pipe(
        Effect.map((summary) => ({ ...summary, id, kind: "ssh" as const })),
      ),
    });
  }
  const service = yield* DeviceService.makeWithHosts(
    hosts,
    undefined,
    () => Effect.succeed("/host.json"),
    installTool,
    options.launchers,
    options.cleanup,
  ).pipe(
    Effect.provide(NodeCrypto.layer),
    Effect.provideService(DeviceHost.DeviceHost, host),
    Effect.provideService(ServerSettings.ServerSettingsService, settings),
  );
  // The host ending a device on its own, as Expo does at a session's limits.
  const endDevice = () => {
    booted = false;
  };
  return {
    service,
    host,
    starts,
    agentStarts,
    agentStops,
    requests,
    settings,
    updateSettings,
    closedSessions,
    connection,
    devices,
    encoderResult,
    screenshotBody,
    discoveryErrors,
    androidAvailable,
    iosAvailable,
    listing,
    endDevice,
    shutdownRequested,
  };
});

describe("idle simulator cleanup", () => {
  const deviceId = DeviceId.make("ABCDEF11-1111-1111-1111-111111111111");
  const threadId = ThreadId.make("owner");
  const input = { deviceId, threadId, platform: "ios" } as const;
  const setup = Effect.fn("idle.setup")(function* (
    options: {
      booted?: boolean;
      physical?: boolean;
      remoteHostId?: string;
      manual?: boolean;
      deferredBoot?: Effect.Effect<void>;
      simctlFailed?: boolean;
      hubError?: string;
      onClose?: Effect.Effect<"ok">;
      threadIdle?: CleanupHost["threadIdle"];
    } = {},
  ) {
    const host = {
      level: null as number | null,
      simctlBoots: 0,
      busy: false,
      extraProcess: "",
      hubs: new Array<string>(),
      parent: 1,
      unavailable: "",
      completedAt: 0,
      onPressure: Effect.void,
      pid: 123,
      active: new Set<ThreadId>(),
      sessions: new Array<{ name: string; device_udid?: string }>(),
    };
    const { deferredBoot } = options;
    const f = yield* fixture(deferredBoot, options.hubError, false, undefined, false, undefined, {
      remoteHostId: options.remoteHostId,
      cleanup: {
        pressure: Effect.suspend(() => host.onPressure.pipe(Effect.map(() => host.level))),
        threadIdle:
          options.threadIdle ??
          ((id, since) =>
            Effect.sync(
              () => !host.active.has(id) && (since === null || host.completedAt <= since),
            )),
        inspect: inspectSimulator,
      },
      processStatus: (command) => {
        if (command === "/usr/bin/xcrun") {
          host.simctlBoots++;
          if (options.simctlFailed) return 1;
        }
        return host.unavailable === command ? 124 : 0;
      },
      hubs: () => host.hubs,
      processes: () =>
        `${host.pid} 1 Mon Dec 14 16:30:26 2026 launchd_sim /Users/test/Devices/${deviceId.toLowerCase()}/data/var/run/launchd_bootstrap.plist\n` +
        (host.busy
          ? `333 1 Mon Dec 14 16:30:26 2026 /usr/bin/xcodebuild test -destination id=${deviceId}`
          : host.extraProcess
            ? `333 ${host.parent} Mon Dec 14 16:30:26 2026 ${host.extraProcess}`
            : ""),
      daemonSessions: host.sessions,
      ...(options.onClose ? { onClose: options.onClose } : {}),
    });
    f.devices.push({
      id: deviceId,
      name: "iPhone",
      platform: "ios",
      version: "iOS 26",
      physical: options.physical ?? false,
      booted: options.booted ?? false,
    });
    const { service, requests } = f;
    yield* service.configure({ enabled: true, agentAccessEnabled: true });
    if (!deferredBoot)
      yield* service.open(
        { ...input, hostId: options.remoteHostId ?? LOCAL_DEVICE_HOST_ID },
        { agentClaim: !options.manual },
      );
    return {
      host,
      service,
      devices: f.devices,
      updateSettings: f.updateSettings,
      closedSessions: f.closedSessions,
      requests,
      sweep: service.sweepSimulators,
      row: service.state.pipe(Effect.map((s) => s.simulatorCleanup?.[0])),
      configure: (
        simulatorIdleMinutes: Settings["simulatorIdleMinutes"],
        simulatorMemoryPressure = true,
      ) => f.updateSettings({ simulatorIdleMinutes, simulatorMemoryPressure }).pipe(Effect.asVoid),
      stopped: () => requests.some((url) => url.endsWith("/shutdown")),
    };
  });

  it.effect(
    "protects queued and held continuations after release until deletion but permits a lone PR watch",
    () =>
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const { threadIdle } = cleanupHost(projections, Effect.succeed(null));
        const idle = threadIdle(threadId, null);
        expect(yield* idle).toBe(false);
        const at = yield* DateTime.now;
        const iso = DateTime.formatIso(at);
        const providerInstanceId = ProviderInstanceId.make("codex");
        const modelSelection = { instanceId: providerInstanceId, model: "test" };
        yield* projections.apply({
          id: EventId.make("create"),
          type: "thread.created",
          threadId,
          occurredAt: at,
          payload: {
            id: threadId,
            projectId: ProjectId.make("project"),
            title: "Owner",
            providerInstanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: null,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: at,
            updatedAt: at,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
            pullRequests: [
              {
                host: "github.com",
                repository: "owner/repo",
                number: 1,
                url: "https://github.com/owner/repo/pull/1",
                source: "agent",
                linkedAt: iso,
                snapshot: null,
                stack: null,
                watch: {
                  startedAt: iso,
                  headSha: null,
                  failedChecks: [],
                  passed: false,
                  passedChecks: [],
                  remarksThrough: iso,
                  remarkIds: [],
                  conflicting: false,
                  wakes: 0,
                },
              },
            ],
          },
        });
        const shell = yield* projections.getThreadShell(threadId);
        if (!shell) throw new Error("missing owner");
        expect(shell.pendingBackgroundTasks).toHaveLength(1);
        const idleWith = (overrides: Partial<typeof projections>) =>
          cleanupHost({ ...projections, ...overrides }, Effect.succeed(null)).threadIdle(
            threadId,
            at.epochMilliseconds,
          );
        expect(yield* idleWith({})).toBe(true);
        for (const change of [
          {
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("input"),
              kind: "user_input",
              createdAt: at,
            },
          },
          { pendingGuestMessageCount: 1 },
          { runningSubagentCount: 1 },
          { pendingBackgroundTasks: [{ taskId: "task", kind: "background_task" }] },
          { activeRunId: RunId.make("active") },
          { activityRunStatus: "running" },
          { latestRunCompletedAt: DateTime.add(at, { milliseconds: 1 }) },
        ] satisfies Partial<typeof shell>[]) {
          expect(
            yield* idleWith({ getThreadShell: () => Effect.succeed({ ...shell, ...change }) }),
            Object.keys(change)[0],
          ).toBe(false);
        }
        const failRead = () =>
          Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
        expect(yield* idleWith({ getThreadShell: failRead })).toBe(false);
        expect(yield* idleWith({ getThreadRecords: failRead })).toBe(false);

        const messageId = MessageId.make("message");
        yield* projections.apply({
          id: EventId.make("before-run"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            id: messageId,
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Continue testing",
            attachments: [],
            streaming: false,
            createdBy: "user",
            creationSource: "web",
            createdAt: at,
            updatedAt: at,
          },
        });
        yield* TestClock.adjust("2 minutes");
        expect(yield* idle).toBe(false);
        yield* TestClock.adjust(1);
        expect(yield* idle).toBe(true);

        const runId = RunId.make("queued");
        const queue = (queueHeld: boolean) =>
          projections.apply({
            id: EventId.make("queue-" + queueHeld),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at,
            payload: {
              id: runId,
              threadId,
              ordinal: 1,
              providerInstanceId,
              modelSelection,
              providerThreadId: null,
              userMessageId: messageId,
              rootNodeId: null,
              activeAttemptId: null,
              status: "queued",
              queueHeld,
              ...(queueHeld ? { usageLimitContinuationOfRunId: RunId.make("limited") } : {}),
              requestedAt: at,
              startedAt: null,
              completedAt: null,
              checkpointId: null,
              contextHandoffId: null,
            },
          });
        const f = yield* setup({
          threadIdle,
          onClose: queue(false).pipe(Effect.orDie, Effect.as("ok" as const)),
        });
        yield* f.configure(15);
        f.host.level = 4;
        yield* f.sweep;
        expect((yield* f.service.state).sessions).toEqual([]);
        expect(f.stopped()).toBe(false);
        const handoff = yield* setup({ threadIdle });
        yield* handoff.configure(15);
        handoff.host.level = 4;
        const caller = yield* handoff.service.open(
          { ...input, threadId: ThreadId.make("other") },
          { agentClaim: true },
        );
        const [claim] = yield* handoff.service.agentClaims(caller);
        if (!claim) throw new Error("missing owner claim");
        const released = yield* handoff.service.releaseIdleClaim(
          claim,
          Effect.succeed(true),
          caller,
        );
        expect(released).toBe(true);
        yield* handoff.service.close({ threadId: caller.threadId, shutdown: false });
        expect((yield* handoff.service.state).sessions).toEqual([]);

        const takeover = yield* setup({ threadIdle });
        yield* takeover.configure(15);
        takeover.host.level = 4;
        const [owner] = yield* takeover.service.sessionsForThread(threadId);
        if (!owner) throw new Error("missing owner session");
        const borrower = yield* takeover.service.open({
          ...input,
          threadId: ThreadId.make("panel"),
        });
        yield* takeover.service.close({
          ...owner,
          requester: { threadId: borrower.threadId, openedAt: borrower.openedAt },
          shutdown: false,
        });
        yield* takeover.service.close({ threadId: borrower.threadId, shutdown: false });
        expect((yield* takeover.service.state).sessions).toEqual([]);

        const scenarios = [f, handoff, takeover];
        for (const queueHeld of [false, true]) {
          if (queueHeld) yield* queue(true);
          yield* TestClock.adjust("1 hour");
          expect(yield* idle).toBe(false);
          for (const scenario of scenarios) {
            yield* scenario.sweep;
            expect(scenario.stopped()).toBe(false);
          }
        }
        const deletedAt = yield* DateTime.now;
        yield* projections.apply({
          id: EventId.make("delete"),
          type: "thread.deleted",
          threadId,
          occurredAt: deletedAt,
          payload: { ...(yield* projections.getThread(threadId)), deletedAt },
        });
        expect(yield* projections.getThreadShell(threadId)).toBeNull();
        expect(yield* idleWith({ findThread: failRead })).toBe(false);
        for (const scenario of scenarios) {
          yield* scenario.sweep;
          expect(scenario.stopped()).toBe(true);
        }
      }).pipe(
        Effect.provide(
          ProjectionStore.layer.pipe(
            Layer.provide(NodeCrypto.layerDigest),
            Layer.provide(SqlitePersistence.layerMemory),
          ),
        ),
      ),
  );

  it.effect(
    "keeps ownership across failed probes and distinguishes external simulator use from discovery",
    () =>
      Effect.gen(function* () {
        const f = yield* setup();
        yield* f.configure(15);
        for (const unavailable of ["/usr/bin/pgrep", "/bin/ps", "pgrep -fl"]) {
          yield* f.sweep;
          expect((yield* f.row)?.idleSince).toBe(0);
          f.host.unavailable = unavailable;
          yield* f.sweep;
          expect((yield* f.row)?.idleSince).toBeNull();
          f.host.unavailable = "";
        }
        for (const command of [
          "/Applications/Xcode.app/Contents/MacOS/Xcode",
          "/usr/bin/simctl list devices --json",
          "xcodebuild test -destination platform=iOS Simulator,id=aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
          "xcodebuild test -destination platform=macOS",
        ]) {
          f.host.extraProcess = command;
          yield* f.sweep;
          expect((yield* f.row)?.idleSince, command).toBe(0);
        }
        f.host.extraProcess =
          "xcodebuild test -only-testing:AgentDeviceRunnerUITests/RunnerTests/testCommand";
        f.host.parent = 222;
        yield* f.sweep;
        expect((yield* f.row)?.idleSince).toBe(0);
        f.host.parent = 223;
        f.host.level = 4;
        for (const command of [
          f.host.extraProcess,
          "/Applications/Xcode.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator",
          "xctest Tests.xctest",
          "xcodebuild test -destination id=" + deviceId.toLowerCase(),
          "simctl spawn " + deviceId.toLowerCase() + " log stream",
        ]) {
          f.host.extraProcess = command;
          yield* f.sweep;
          expect((yield* f.row)?.idleSince, command).toBeNull();
        }
        expect(f.stopped()).toBe(false);
      }),
  );

  it.effect("defers cleanup while a foreign local or SSH hub could serve iOS viewers", () =>
    Effect.gen(function* () {
      const f = yield* setup();
      yield* f.configure(15);
      f.host.level = 4;
      const entry = "/node_modules/expo-device-hub/dist/server/cli.mjs --port ";
      const local = "/Users/test/.mtalk/tools/expo-device-hub/0.26.1" + entry;
      const dev = "/tmp/mTalk dev/tools/expo-device-hub/0.27.0" + entry;
      const ssh = "/Users/test/.mtalk/device/tools/expo-device-hub@0.26.1" + entry;
      f.host.hubs.push(
        "410 node " + local + "5000",
        "411 node " + ssh + "5001 --platform android",
        "412 node " + dev + "5002 --platform=android",
      );
      for (const foreign of [
        "413 node " + local + "5003",
        "414 node " + dev + "5004 --platform ios",
        "415 node " + ssh + "5005",
        "416 node " + dev + "5006 --platform android --platform ios",
        "unknown node " + ssh + "5007 --platform android",
      ]) {
        f.host.hubs.push(foreign);
        yield* f.sweep;
        expect(f.stopped(), foreign).toBe(false);
        f.host.hubs.pop();
      }
      yield* f.sweep;
      expect(f.stopped()).toBe(true);
    }),
  );

  it.effect("bridges panel opens and reconnects at critical pressure", () =>
    Effect.gen(function* () {
      const f = yield* setup();
      yield* f.configure(15);
      f.host.level = 4;
      yield* f.service.open({ ...input, threadId: ThreadId.make("panel") });
      yield* TestClock.adjust(4999);
      yield* f.sweep;
      expect(f.stopped()).toBe(false);
      yield* Effect.scoped(f.service.viewSimulator(deviceId));
      yield* TestClock.adjust(4999);
      yield* f.sweep;
      expect(f.stopped()).toBe(false);
      yield* TestClock.adjust(1);
      yield* f.sweep;
      expect(f.stopped()).toBe(true);
    }),
  );

  it.effect("protects read-only WebRTC viewers independently until their matching closes", () =>
    Effect.gen(function* () {
      const f = yield* setup();
      yield* f.configure(15);
      f.host.level = 4;
      yield* f.service.simulatorPeer(deviceId.toLowerCase(), "first", true);
      yield* f.service.simulatorPeer(deviceId, "second", true);
      yield* f.service.simulatorPeer(deviceId, "second", false);
      yield* f.sweep;
      expect(f.stopped()).toBe(false);
      yield* f.service.simulatorPeer(deviceId, "first", false);
      yield* f.sweep;
      expect(f.stopped()).toBe(true);
    }),
  );

  it.effect.each([
    "reboot",
    "test",
    "thread",
    "completed",
    "viewer",
    "open",
    "daemon",
    "settings",
    "pressure",
    "keep",
  ])("cancels the first critical sweep when %s changes during the final pressure read", (change) =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      let released = false;
      const f = yield* setup({
        onClose: Effect.sync(() => {
          released = true;
          return "ok" as const;
        }),
      });
      yield* f.configure(15);
      f.host.level = 4;
      f.host.onPressure = Effect.suspend(() =>
        released
          ? Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(finish)))
          : Effect.void,
      );
      const fiber = yield* Effect.forkChild(f.sweep);
      yield* Deferred.await(entered);
      const row = yield* f.row;
      if (!row) throw new Error("missing boot");
      switch (change) {
        case "reboot":
          f.host.pid++;
          break;
        case "test":
          f.host.busy = true;
          break;
        case "thread":
          f.host.active.add(threadId);
          break;
        case "completed":
          yield* TestClock.adjust(1);
          f.host.completedAt = 1;
          break;
        case "viewer":
          yield* Effect.scoped(f.service.viewSimulator(deviceId.toLowerCase()));
          break;
        case "open":
          yield* f.service.protectAgentClaim({ threadId, deviceId }, () => Effect.void);
          break;
        case "daemon": {
          const name = yield* agentDeviceSession(threadId, LOCAL_DEVICE_HOST_ID, deviceId).pipe(
            Effect.provide(NodeCrypto.layerDigest),
          );
          f.host.sessions.push({ name, device_udid: deviceId.toLowerCase() });
          break;
        }
        case "settings":
          yield* f.configure(null);
          break;
        case "pressure":
          f.host.level = 1;
          break;
        case "keep":
          yield* f.service.simulatorCleanup({ deviceId, bootId: row.bootId, action: "keep" });
          break;
      }
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(fiber);
      expect(f.stopped()).toBe(false);
      expect((yield* f.service.state).sessions).toEqual([]);
      if (change === "keep") expect((yield* f.row)?.keepRunning).toBe(true);
      if (change === "thread" || change === "daemon") {
        yield* f.sweep;
        expect(f.stopped()).toBe(false);
      }
    }),
  );

  it.effect("falls back to the hub without claiming a raced boot and preserves hub errors", () =>
    Effect.gen(function* () {
      const f = yield* setup({ simctlFailed: true });
      expect(f.requests.some((url) => url.endsWith("/api/devices/boot"))).toBe(true);
      expect(f.requests.some((url) => url.endsWith("/grid/api/start"))).toBe(true);
      expect(yield* f.row).toBeUndefined();
      const error = yield* setup({
        simctlFailed: true,
        hubError: "Unable to boot iOS simulator",
      }).pipe(Effect.flip);
      expect(error._tag).toBe("DeviceBootError");
      expect(error.message).toContain("Unable to boot iOS simulator");
    }),
  );

  it.effect.each([{ physical: true }, { remoteHostId: "mac-mini" }])(
    "routes excluded iOS cold opens through the hub without taking ownership (%j)",
    (options) =>
      Effect.gen(function* () {
        const f = yield* setup(options);
        expect(f.host.simctlBoots).toBe(0);
        expect(f.requests.some((url) => url.endsWith("/api/devices/boot"))).toBe(true);
        expect(yield* f.row).toBeUndefined();
      }),
  );

  it.effect.each([{ booted: true }, { manual: true }])(
    "leaves an unowned simulator alone (%j)",
    (options) =>
      Effect.gen(function* () {
        const f = yield* setup(options);
        f.host.level = 4;
        yield* f.configure(15);
        yield* f.sweep;
        expect(yield* f.row).toBeUndefined();
        expect(f.stopped()).toBe(false);
      }),
  );

  it.effect.each([
    { level: 1, minutes: 30, accelerate: true },
    { level: 2, minutes: 5, accelerate: true },
    { level: 4, minutes: 0, accelerate: true },
    { level: null, minutes: 30, accelerate: true },
    { level: 4, minutes: 30, accelerate: false },
  ])(
    "honors pressure $level and acceleration $accelerate at $minutes minutes",
    ({ level, minutes, accelerate }) =>
      Effect.gen(function* () {
        const f = yield* setup();
        f.host.level = level;
        yield* f.sweep;
        expect((yield* f.row)?.stopAt).toBeNull();
        expect(f.stopped()).toBe(false);
        yield* TestClock.adjust("1 hour");
        yield* f.configure(30, accelerate);
        yield* f.sweep;
        if (minutes > 0) {
          const deadline = { idleSince: 3_600_000, stopAt: 3_600_000 + minutes * 60_000 };
          expect(yield* f.row).toMatchObject(deadline);
          yield* TestClock.adjust(minutes * 60_000 - 1);
          yield* f.sweep;
          expect(yield* f.row).toMatchObject(deadline);
          expect(f.stopped()).toBe(false);
          yield* TestClock.adjust(1);
          yield* f.sweep;
        }
        expect(f.stopped()).toBe(true);
        expect(yield* f.row).toBeUndefined();
        expect((yield* f.service.state).sessions).toHaveLength(0);
      }),
  );

  it.effect("never closes a claim name that the daemon reports on another device", () =>
    Effect.gen(function* () {
      const f = yield* setup();
      yield* f.configure(15);
      f.host.level = 4;
      const name = yield* agentDeviceSession(threadId, LOCAL_DEVICE_HOST_ID, deviceId).pipe(
        Effect.provide(NodeCrypto.layerDigest),
      );
      const other = "22222222-2222-2222-2222-222222222222";
      f.host.sessions.push({ name, device_udid: other });
      yield* f.sweep;
      expect(f.closedSessions).toEqual([]);
      expect(f.stopped()).toBe(false);
      f.host.sessions[0] = { name: "unrelated" };
      yield* f.sweep;
      expect(f.closedSessions).toEqual([]);
      expect(f.stopped()).toBe(false);
      f.host.sessions[0] = { name: "unrelated", device_udid: other };
      yield* f.sweep;
      expect(f.closedSessions).toHaveLength(1);
      expect(f.stopped()).toBe(true);
    }),
  );

  it.effect.each(["enableDeviceSupport", "enableAgentDeviceAccess"] as const)(
    "forgets ownership when a direct %s toggle interrupts a settings-triggered sweep",
    (key) =>
      Effect.gen(function* () {
        const f = yield* setup();
        const entered = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        f.host.level = 4;
        f.host.onPressure = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
        );
        yield* f.updateSettings({ simulatorIdleMinutes: 15, simulatorMemoryPressure: true });
        yield* Deferred.await(entered);
        const updates = yield* f.service.subscribe;
        yield* f.updateSettings({ [key]: false });
        yield* f.updateSettings({ [key]: true });
        expect((yield* PubSub.take(updates)).simulatorCleanup).toEqual([]);
        yield* Deferred.succeed(finish, undefined);
        yield* f.sweep;
        expect(yield* f.row).toBeUndefined();
        expect(f.closedSessions).toEqual([]);
        expect(f.stopped()).toBe(false);
      }),
  );

  it.effect.each([true, false])(
    "starts fresh after toggling auto-stop during a blocked sweep (prior deadline: %s)",
    (priorDeadline) =>
      Effect.gen(function* () {
        const f = yield* setup();
        const entered = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const timeout = 15 * 60_000;
        if (priorDeadline) {
          const updates = yield* f.service.subscribe;
          yield* f.updateSettings({ simulatorIdleMinutes: 15, simulatorMemoryPressure: false });
          expect((yield* PubSub.take(updates)).simulatorCleanup?.[0]?.stopAt).toBe(timeout);
          yield* TestClock.adjust(timeout - 1);
        }
        f.host.onPressure = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
        );
        yield* f.updateSettings({ simulatorIdleMinutes: 15, simulatorMemoryPressure: true });
        yield* Deferred.await(entered);
        if (!priorDeadline) yield* TestClock.adjust(timeout - 1);
        yield* f.updateSettings({ simulatorIdleMinutes: null });
        yield* TestClock.adjust(1);
        yield* f.updateSettings({ simulatorIdleMinutes: 15 });
        yield* Deferred.succeed(finish, undefined);
        yield* f.sweep;
        expect(f.closedSessions).toEqual([]);
        expect(f.stopped()).toBe(false);
        expect(yield* f.row).toMatchObject({ idleSince: timeout, stopAt: 2 * timeout });
      }),
  );

  it.effect("does not reclaim a boot that completes after device access was revoked", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const f = yield* setup({
        deferredBoot: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
        ),
      });
      const opening = yield* Effect.forkChild(f.service.open(input, { agentClaim: true }));
      yield* Deferred.await(entered);
      yield* f.service.configure({ agentAccessEnabled: false });
      yield* f.service.configure({ agentAccessEnabled: true });
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(opening);
      expect(yield* f.row).toBeUndefined();
    }),
  );

  it.effect("adjusts an active deadline from the original idle time", () =>
    Effect.gen(function* () {
      const f = yield* setup();
      const updates = yield* f.service.subscribe;
      yield* f.updateSettings({ simulatorIdleMinutes: 30 });
      expect((yield* PubSub.take(updates)).simulatorCleanup?.[0]?.stopAt).toBe(30 * 60_000);
      yield* TestClock.adjust("10 minutes");
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      f.host.onPressure = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
      );
      const checking = yield* Effect.forkChild(f.sweep);
      yield* Deferred.await(entered);
      yield* f.updateSettings({ simulatorIdleMinutes: 15 });
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(checking);
      expect((yield* PubSub.take(updates)).simulatorCleanup?.[0]).toMatchObject({
        idleSince: 0,
        stopAt: 15 * 60_000,
      });
      f.host.level = 2;
      yield* f.sweep;
      expect(f.stopped()).toBe(true);
    }),
  );

  it.effect(
    "protects shared threads, tests, viewers, holds and unknown sessions even under critical pressure",
    () =>
      Effect.gen(function* () {
        const f = yield* setup();
        const other = ThreadId.make("other");
        yield* f.service.open({ ...input, threadId: other }, { agentClaim: true });
        yield* f.sweep;
        const first = yield* f.row;
        if (!first) throw new Error("missing cleanup row");
        const boot = { deviceId, bootId: first.bootId };
        yield* f.configure(15);
        f.host.level = 4;
        f.host.active.add(other);
        yield* f.sweep;
        f.host.active.clear();
        f.host.busy = true;
        yield* f.sweep;
        f.host.busy = false;
        f.host.sessions.push({ name: "other-instance", device_udid: deviceId });
        yield* f.sweep;
        f.host.sessions.length = 0;
        yield* Effect.scoped(f.service.viewSimulator(deviceId).pipe(Effect.andThen(f.sweep)));
        yield* f.service.simulatorCleanup({ ...boot, action: "keep" });
        yield* f.sweep;
        expect((yield* f.row)?.keepRunning).toBe(true);
        f.host.level = 2;
        yield* TestClock.adjust(5000);
        yield* f.service.simulatorCleanup({ ...boot, action: "allow" });
        expect((yield* f.row)?.stopAt).toBe(5000 + 5 * 60_000);
        expect(f.stopped()).toBe(false);
        f.host.pid++;
        yield* f.sweep;
        expect(yield* f.row).toBeUndefined();
        expect(f.stopped()).toBe(false);
      }),
  );

  it.effect("honors Stop idle queued behind a sweep of the same idle period", () =>
    Effect.gen(function* () {
      const f = yield* setup();
      const updates = yield* f.service.subscribe;
      yield* f.updateSettings({ simulatorIdleMinutes: 30 });
      const row = (yield* PubSub.take(updates)).simulatorCleanup?.[0];
      if (!row || row.idleSince === null) throw new Error("missing idle simulator");
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      f.host.onPressure = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(finish)),
      );
      const sweep = yield* Effect.forkChild(f.sweep);
      yield* Deferred.await(entered);
      const stop = yield* Effect.forkChild(
        f.service.simulatorCleanup({
          action: "stopIdle",
          deviceId,
          bootId: row.bootId,
          idleSince: row.idleSince,
        }),
        { startImmediately: true },
      );
      yield* f.updateSettings({ simulatorIdleMinutes: null });
      expect((yield* PubSub.take(updates)).simulatorCleanup?.[0]).toEqual({ ...row, stopAt: null });
      yield* Deferred.succeed(finish, undefined);
      yield* Fiber.join(sweep);
      yield* Fiber.join(stop);
      expect(f.stopped()).toBe(true);
    }),
  );

  it.effect("revalidates a manual stop after a viewer arrives during daemon release", () =>
    Effect.gen(function* () {
      const entered = yield* Deferred.make<void>();
      const finish = yield* Deferred.make<void>();
      const f = yield* setup({
        onClose: Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(finish)),
          Effect.as("ok" as const),
        ),
      });
      const manual = yield* f.service.open({ ...input, threadId: ThreadId.make("viewer") });
      yield* TestClock.adjust(5000);
      yield* f.sweep;
      const row = yield* f.row;
      if (!row || row.idleSince === null) throw new Error("missing idle simulator");
      const stop = {
        deviceId,
        bootId: row.bootId,
        action: "stopIdle",
        idleSince: row.idleSince,
      } as const;
      const fiber = yield* Effect.forkChild(f.service.simulatorCleanup(stop));
      yield* Deferred.await(entered);
      const otherDevice = DeviceId.make("22222222-2222-2222-2222-222222222222");
      f.devices.push({ ...f.devices[0]!, id: otherDevice });
      yield* f.service.open({ ...input, deviceId: otherDevice });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* f.service.viewSimulator(deviceId);
          yield* Deferred.succeed(finish, undefined);
          yield* Fiber.join(fiber);
        }),
      );
      expect((yield* f.service.state).sessions).toContain(manual);
      yield* TestClock.adjust(5000);
      yield* f.sweep;
      yield* f.service.simulatorCleanup(stop);
      expect(f.stopped()).toBe(false);
      yield* f.service.simulatorCleanup({ ...stop, idleSince: 10000 });
      expect(f.stopped()).toBe(true);
    }),
  );

  it.effect(
    "persists boot ownership across restarts, prunes changed boots offline, and wakes readiness to stop live idle boots",
    () =>
      Effect.gen(function* () {
        let saved: ReadonlyArray<PersistedSimulatorOwnership> = [];
        let offlineBootId: string | null = "123-Mon Dec 14 16:30:26 2026";
        const ownership = {
          load: Effect.sync(() => saved),
          save: (entries: ReadonlyArray<PersistedSimulatorOwnership>) =>
            Effect.sync(() => {
              saved = entries;
            }),
        };

        // First boot records ownership and persists keepRunning toggles.
        const first = yield* fixture(undefined, undefined, false, undefined, false, undefined, {
          cleanup: {
            pressure: Effect.succeed(null),
            threadIdle: () => Effect.succeed(true),
            inspect: inspectSimulator,
            inspectOffline: () => Effect.succeed({ bootId: offlineBootId, busy: false }),
            ownership,
          },
          processes: () =>
            `123 1 Mon Dec 14 16:30:26 2026 launchd_sim /Users/test/Devices/${deviceId.toLowerCase()}/data/var/run/launchd_bootstrap.plist\n`,
        });
        first.devices.push({
          id: deviceId,
          name: "iPhone",
          platform: "ios",
          version: "iOS 26",
          physical: false,
          booted: false,
        });
        yield* first.service.configure({ enabled: true, agentAccessEnabled: true });
        yield* first.service.open({ ...input, hostId: LOCAL_DEVICE_HOST_ID }, { agentClaim: true });
        expect(saved).toEqual([
          {
            deviceId,
            name: "iPhone",
            bootId: "123-Mon Dec 14 16:30:26 2026",
            keepRunning: false,
          },
        ]);

        // Keep-running toggle updates persisted ownership, and disabling device support clears it.
        yield* first.service.simulatorCleanup({
          deviceId,
          bootId: "123-Mon Dec 14 16:30:26 2026",
          action: "keep",
        });
        expect(saved[0]?.keepRunning).toBe(true);
        yield* first.service.configure({ enabled: false });
        expect(saved).toEqual([]);

        // Restart when the saved boot is gone: offline inspect prunes it without starting the hub.
        saved = [
          {
            deviceId,
            name: "iPhone",
            bootId: "123-Mon Dec 14 16:30:26 2026",
            keepRunning: false,
          },
        ];
        const restartedPruned = yield* fixture(
          undefined,
          undefined,
          false,
          undefined,
          false,
          undefined,
          {
            cleanup: {
              pressure: Effect.succeed(null),
              threadIdle: () => Effect.succeed(true),
              inspect: inspectSimulator,
              inspectOffline: () => Effect.succeed({ bootId: null, busy: false }),
              ownership,
            },
            initialSettings: {
              enableDeviceSupport: true,
              enableAgentDeviceAccess: true,
              simulatorIdleMinutes: 30,
            },
          },
        );
        restartedPruned.connection.online = false;
        expect((yield* restartedPruned.service.state).simulatorCleanup).toHaveLength(1);
        yield* restartedPruned.service.sweepSimulators;
        expect((yield* restartedPruned.service.state).simulatorCleanup).toEqual([]);
        expect(saved).toEqual([]);
        expect(restartedPruned.agentStarts).toEqual([]);

        // Restart when the saved boot is kept running or auto-stop is off: never wakes readiness.
        saved = [
          {
            deviceId,
            name: "iPhone",
            bootId: "123-Mon Dec 14 16:30:26 2026",
            keepRunning: true,
          },
        ];
        const restartedKept = yield* fixture(
          undefined,
          undefined,
          false,
          undefined,
          false,
          undefined,
          {
            cleanup: {
              pressure: Effect.succeed(null),
              threadIdle: () => Effect.succeed(true),
              inspect: inspectSimulator,
              inspectOffline: () =>
                Effect.succeed({ bootId: "123-Mon Dec 14 16:30:26 2026", busy: false }),
              ownership,
            },
            initialSettings: {
              enableDeviceSupport: true,
              enableAgentDeviceAccess: true,
              simulatorIdleMinutes: 30,
            },
          },
        );
        yield* restartedKept.service.sweepSimulators;
        yield* TestClock.adjust(30 * 60_000);
        yield* restartedKept.service.sweepSimulators;
        expect(restartedKept.agentStarts).toEqual([]);

        // Restart when the saved boot IS still alive and our own hub is running without agent daemon:
        // uses ready.hubPid so our own hub is not treated as busy, tracks deadline offline, then stops.
        saved = [
          {
            deviceId,
            name: "iPhone",
            bootId: "123-Mon Dec 14 16:30:26 2026",
            keepRunning: false,
          },
        ];
        const restartedLive = yield* fixture(
          undefined,
          undefined,
          false,
          undefined,
          false,
          undefined,
          {
            cleanup: {
              pressure: Effect.succeed(null),
              threadIdle: () => Effect.succeed(true),
              inspect: inspectSimulator,
              inspectOffline: () =>
                Effect.succeed({ bootId: "123-Mon Dec 14 16:30:26 2026", busy: true }),
              ownership,
            },
            initialSettings: {
              enableDeviceSupport: true,
              enableAgentDeviceAccess: true,
              simulatorIdleMinutes: 30,
            },
            hubs: () => [
              "410 node /Users/test/.mtalk/tools/expo-device-hub/0.26.1/node_modules/expo-device-hub/dist/server/cli.mjs --port 53018",
            ],
            processes: () =>
              `123 1 Mon Dec 14 16:30:26 2026 launchd_sim /Users/test/Devices/${deviceId.toLowerCase()}/data/var/run/launchd_bootstrap.plist\n`,
          },
        );
        yield* restartedLive.service.sweepSimulators;
        expect(restartedLive.agentStarts).toEqual([]);
        expect((yield* restartedLive.service.state).simulatorCleanup?.[0]?.stopAt).toBe(
          60 * 60_000,
        );
        yield* TestClock.adjust(30 * 60_000);
        yield* restartedLive.service.sweepSimulators;
        expect(restartedLive.agentStarts.length).toBe(1);
        expect(restartedLive.requests.some((url) => url.endsWith("/shutdown"))).toBe(true);
        expect(saved).toEqual([]);

        // Failed readiness wake backs off for that bootId and clears the past stopAt deadline.
        saved = [
          {
            deviceId,
            name: "iPhone",
            bootId: "123-Mon Dec 14 16:30:26 2026",
            keepRunning: false,
          },
        ];
        const restartedWakeFail = yield* fixture(
          undefined,
          undefined,
          false,
          new DeviceHost.AgentDeviceStartError({
            hostId: LOCAL_DEVICE_HOST_ID,
            stateDir: "/tmp/mtalk-sim-fail",
            exitCode: 1,
            reason: "command_failed",
            cause: new Error("daemon missing"),
          }),
          false,
          undefined,
          {
            cleanup: {
              pressure: Effect.succeed(null),
              threadIdle: () => Effect.succeed(true),
              inspect: inspectSimulator,
              inspectOffline: () =>
                Effect.succeed({ bootId: "123-Mon Dec 14 16:30:26 2026", busy: false }),
              ownership,
            },
            initialSettings: {
              enableDeviceSupport: true,
              enableAgentDeviceAccess: true,
              simulatorIdleMinutes: 30,
            },
            processes: () =>
              `123 1 Mon Dec 14 16:30:26 2026 launchd_sim /Users/test/Devices/${deviceId.toLowerCase()}/data/var/run/launchd_bootstrap.plist\n`,
          },
        );
        const statusSub = yield* restartedWakeFail.service.subscribe;
        yield* restartedWakeFail.service.sweepSimulators;
        yield* TestClock.adjust(30 * 60_000);
        yield* restartedWakeFail.service.sweepSimulators;
        const firstWakeUpdates = yield* PubSub.takeAll(statusSub);
        expect(
          firstWakeUpdates.some(
            (update) => update.hostStatuses[LOCAL_DEVICE_HOST_ID]?.status === "failed",
          ),
        ).toBe(true);
        expect((yield* restartedWakeFail.service.state).simulatorCleanup?.[0]?.stopAt).toBeNull();
        // Subsequent sweep backs off cleanly: no retry, no new status/state publish.
        yield* restartedWakeFail.service.sweepSimulators;
        expect(yield* PubSub.takeUpTo(statusSub, 10)).toEqual([]);
        expect(restartedWakeFail.agentStarts).toEqual([]);
      }),
  );

  it.effect("file ownership store round-trips valid entries and ignores malformed JSON", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-sim-ownership-" });
        const store = yield* makeFileSimulatorOwnershipStore(fs, path, dir);
        expect(yield* store.load).toEqual([]);
        const entry: PersistedSimulatorOwnership = {
          deviceId,
          name: "iPhone 17 Pro",
          bootId: "456-Tue Dec 15 10:00:00 2026",
          keepRunning: true,
        };
        yield* store.save([entry]);
        expect(yield* store.load).toEqual([entry]);
        yield* fs.writeFileString(path.join(dir, "simulator-cleanup-ownership.json"), "{bad json");
        expect(yield* store.load).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("device setup consent", () => {
  it.effect("stops helpers started before the settings notification arrives", () =>
    Effect.gen(function* () {
      const { service, settings, starts, agentStops } = yield* fixture();
      yield* settings.updateSettings({ enableDeviceSupport: true });
      yield* service.readiness();
      yield* service.configure({ enabled: false });
      expect(starts).toEqual(["start", "stop"]);

      yield* service.configure({ enabled: true });
      yield* settings.updateSettings({ enableAgentDeviceAccess: true });
      expect(yield* service.agentReadinessIfSupported()).not.toBeNull();
      yield* service.configure({ agentAccessEnabled: false });
      expect(agentStops).toEqual(["stop"]);
    }),
  );

  it.effect("applies direct settings changes to the running service", () =>
    Effect.gen(function* () {
      const { service, settings, starts, agentStops } = yield* fixture();
      yield* settings.updateSettings({
        enableDeviceSupport: true,
        enableAgentDeviceAccess: true,
        deviceOnboardingCompleted: true,
      });
      const enabled = yield* service.list;
      expect(enabled.agentAccessEnabled).toBe(true);
      expect(enabled.onboardingCompleted).toBe(true);
      yield* settings.updateSettings({ enableAgentDeviceAccess: false });
      expect((yield* service.list).agentAccessEnabled).toBe(false);
      expect(agentStops).toEqual(["stop"]);
      yield* settings.updateSettings({ enableDeviceSupport: false });
      expect(yield* service.list).toMatchObject({
        hostStatus: "disabled",
        devices: [],
        sessions: [],
      });
      expect(starts.at(-1)).toBe("stop");
    }),
  );
  it.effect("listing and provider startup do not start helpers before consent", () =>
    Effect.gen(function* () {
      const { service, starts, requests } = yield* fixture();
      expect((yield* service.list).hostStatus).toBe("disabled");
      expect(yield* service.readinessIfSupported()).toBeNull();
      const readiness = yield* service.readiness().pipe(Effect.result);
      expect(readiness._tag).toBe("Failure");
      expect(starts).toEqual([]);
      expect(requests).toEqual([]);
    }),
  );

  it.effect(
    "explicit setup discovers never-booted AVDs; disabling stops helpers and blocks agents",
    () =>
      Effect.gen(function* () {
        const { service, starts, settings } = yield* fixture();
        const state = yield* service.configure({ enabled: true });
        expect((yield* settings.getSettings).enableDeviceSupport).toBe(true);
        expect(state.devices.map((device) => [device.id, device.booted])).toEqual([
          ["Pixel_API_35", false],
        ]);
        expect(starts).toEqual(["start"]);
        const disabled = yield* service.configure({ enabled: false });
        expect(disabled.hostStatus).toBe("disabled");
        expect(disabled.devices).toEqual([]);
        expect((yield* settings.getSettings).enableDeviceSupport).toBe(false);
        expect(yield* service.readinessIfSupported()).toBeNull();
        expect(starts).toEqual(["start", "stop"]);
      }),
  );

  it.effect("boots a stopped Android AVD and uses its emulator serial without duplicating it", () =>
    Effect.gen(function* () {
      const { service, listing, requests } = yield* fixture();
      yield* service.configure({ enabled: true });
      const oldListingReady = yield* Deferred.make<void>();
      const releaseOldListing = yield* Deferred.make<void>();
      listing.afterNextResult = Deferred.succeed(oldListingReady, undefined).pipe(
        Effect.andThen(Deferred.await(releaseOldListing)),
      );
      const oldList = yield* Effect.forkChild(service.list);
      yield* Deferred.await(oldListingReady);
      const session = yield* service.open({
        threadId: ThreadId.make("thread-1"),
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      expect(session.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
      yield* Deferred.succeed(releaseOldListing, undefined);
      yield* Fiber.join(oldList);
      const state = yield* service.state;
      expect(state.devices.map((device) => device.id)).toEqual(["emulator-5554"]);
      expect(state.bootingDevices).toEqual([]);
    }),
  );

  it.effect("blocks only emulator video until ffmpeg is usable, then allows retry", () =>
    Effect.gen(function* () {
      const { service, requests, devices, encoderResult } = yield* fixture();
      devices.push(
        {
          id: DeviceId.make("physical-android"),
          name: "Pixel",
          platform: "android",
          version: "Android 15",
          booted: true,
          physical: true,
        },
        {
          id: DeviceId.make("ios-simulator"),
          name: "iPhone",
          platform: "ios",
          version: "iOS 18",
          booted: true,
          physical: false,
        },
      );
      yield* Ref.set(encoderResult, { code: 127, stdout: "", stderr: "spawn ffmpeg ENOENT" });
      const state = yield* service.configure({ enabled: true });
      expect(state.devices.map((device) => device.id)).toEqual([
        "ios-simulator",
        "physical-android",
        "Pixel_API_35",
      ]);
      const threadId = ThreadId.make("emulator-video-readiness");
      const physical = yield* service.open({
        threadId,
        deviceId: "physical-android",
        platform: "android",
      });
      const ios = yield* service.open({ threadId, deviceId: "ios-simulator", platform: "ios" });
      expect(physical.deviceId).toBe("physical-android");
      expect(ios.deviceId).toBe("ios-simulator");

      const openEmulator = service.open({
        threadId,
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      const missing = yield* openEmulator.pipe(Effect.flip);
      expect(missing.message).toMatch(/ffmpeg/i);
      expect(missing.message).toMatch(/emulator/i);
      expect(requests.filter((url) => url.endsWith("/boot"))).toEqual([]);
      expect((yield* service.state).sessions).toEqual([physical, ios]);
      expect((yield* service.state).bootingDevices ?? []).toEqual([]);

      yield* Ref.set(encoderResult, { code: 1, stdout: "", stderr: "cannot execute ffmpeg" });
      expect((yield* openEmulator.pipe(Effect.flip)).message).toMatch(/ffmpeg/i);
      yield* Ref.set(encoderResult, {
        code: 0,
        stdout: " V....D libx264rgb   libx264 H.264 / AVC RGB (codec h264)",
        stderr: "",
      });
      expect((yield* openEmulator.pipe(Effect.flip)).message).toMatch(/libx264/i);
      expect(requests.filter((url) => url.endsWith("/boot"))).toEqual([]);
      expect((yield* service.state).sessions).toEqual([physical, ios]);

      devices.push({
        id: DeviceId.make("emulator-5556"),
        name: "Already_booted",
        platform: "android",
        version: "Android 15",
        booted: true,
        physical: false,
      });
      expect(
        (yield* service
          .open({ threadId, deviceId: "emulator-5556", platform: "android" })
          .pipe(Effect.flip)).message,
      ).toMatch(/libx264/i);

      yield* Ref.set(encoderResult, { code: 0, stdout: " V....D libx264", stderr: "" });
      const emulator = yield* openEmulator;
      expect(emulator.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
    }),
  );

  it.effect("installs agent support only after the separate agent permission", () =>
    Effect.gen(function* () {
      const { service, agentStarts, agentStops, settings } = yield* fixture();
      yield* service.configure({ enabled: true });
      expect(agentStarts).toEqual([]);
      expect(yield* service.agentReadinessIfSupported()).toBeNull();

      yield* service.configure({ agentAccessEnabled: true });
      expect(agentStarts).toEqual(["start"]);
      expect((yield* settings.getSettings).enableAgentDeviceAccess).toBe(true);
      expect((yield* service.state).agentAccessEnabled).toBe(true);

      yield* service.configure({ agentAccessEnabled: false, onboardingCompleted: true });
      expect(agentStops).toEqual(["stop"]);
      expect((yield* service.state).onboardingCompleted).toBe(true);
      expect((yield* settings.getSettings).deviceOnboardingCompleted).toBe(true);
    }),
  );
});

const layerSecretResolver = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

it.effect.each([
  {
    case: "keeps it on a host that can miss a device for one listing",
    endsDevices: false,
    kept: 1,
  },
])("when a host stops listing a session's device, $case", ({ endsDevices, kept }) =>
  Effect.gen(function* () {
    const { service, endDevice } = yield* fixture(
      Effect.void,
      undefined,
      false,
      undefined,
      false,
      undefined,
      { endsDevices },
    );
    yield* service.configure({ enabled: true });
    const threadId = ThreadId.make("ended-by-host");
    yield* service.open({ threadId, deviceId: "Pixel_API_35", platform: "android" });
    expect((yield* service.state).sessions.map((session) => session.deviceId)).toEqual([
      "emulator-5554",
    ]);
    endDevice();
    yield* service.list;
    expect((yield* service.state).sessions).toHaveLength(kept);
  }),
);

describe("device discovery after server restart", () => {
  it.effect("captures an explicit device before any client lists devices", () =>
    Effect.gen(function* () {
      const { service, settings, requests } = yield* fixture();
      yield* settings.updateSettings({ enableDeviceSupport: true });
      expect((yield* service.state).devices).toEqual([]);
      const capture = yield* service.screenshot({ deviceId: DeviceId.make("Pixel_API_35") });
      expect(capture.device.id).toBe("Pixel_API_35");
      expect(capture.png).toEqual(minimalPng);
      expect(requests.some((url) => url.endsWith("/api/devices"))).toBe(true);
    }),
  );
});

// The hub reports `error` as a util.inspect of Node's exec error.
const simctlMessage = "[apple-utils] Failed to run `xcrun simctl list devices --json`:";

it.effect(
  "keeps the last simulators while simctl cannot list them, and drops them once it can",
  () =>
    Effect.gen(function* () {
      const { service, devices, discoveryErrors } = yield* fixture();
      const simulator = {
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      } as const;
      devices.push(simulator, { ...simulator, id: DeviceId.make("pixel"), platform: "android" });
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      yield* service.agentReadinessIfSupported();
      devices.length = 0;
      yield* Ref.set(discoveryErrors, [{ message: simctlMessage }]);
      const failed = yield* service.list;
      expect(failed.devices.map((device) => device.id)).toEqual(["iphone", "Pixel_API_35"]);
      expect(failed.hostStatuses.local).toEqual({
        status: "ready",
        detail: simctlMessage,
        incompletePlatforms: ["ios"],
      });
      yield* service.agentReadinessIfSupported();
      expect((yield* service.state).hostStatuses.local).toEqual(failed.hostStatuses.local);
      yield* Ref.set(discoveryErrors, []);
      const recovered = yield* service.list;
      expect(recovered.devices.map((device) => device.id)).toEqual(["Pixel_API_35"]);
      expect(recovered.hostStatuses.local).toEqual({ status: "ready" });
    }),
);

it.effect.each([
  {
    ios: true,
    android: true,
    incompletePlatforms: ["ios", "android"],
    kept: ["iphone", "Pixel_API_35"],
  },
] as const)(
  "keeps the devices of listable platforms when the hub does not answer within 40 seconds (iOS: $ios, Android SDK: $android)",
  ({ ios, android, incompletePlatforms, kept }) =>
    Effect.gen(function* () {
      const { service, devices, listing, androidAvailable, iosAvailable } = yield* fixture();
      yield* Ref.set(androidAvailable, android);
      yield* Ref.set(iosAvailable, ios);
      devices.push({
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      });
      yield* service.configure({ enabled: true });
      listing.hangs = true;
      const listed = yield* service.list.pipe(Effect.forkScoped);
      yield* Deferred.await(listing.requested);
      yield* TestClock.adjust("40 seconds");
      const timedOut = yield* Fiber.join(listed);
      expect(timedOut.devices.map((device) => device.id)).toEqual(kept);
      expect(timedOut.hostStatuses.local).toEqual({
        status: "ready",
        detail: "The device hub did not answer within 40 seconds.",
        incompletePlatforms,
      });
      expect(
        yield* service.locateDevice({ deviceId: DeviceId.make("emulator-5562") }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "DeviceListFailedError", hosts: [{ id: LOCAL_DEVICE_HOST_ID }] });
    }),
);

it.effect.each([
  {
    diagnostic:
      "The emulator process exited with code 1.\nTry manually: emulator -avd Pixel_API_35",
    reason: "launch_failed",
    message: "could not start",
  },
] as const)("normalizes boot failure: $reason", ({ diagnostic, message }) =>
  Effect.gen(function* () {
    const { service } = yield* fixture(Effect.void, diagnostic);
    yield* service.configure({ enabled: true });
    const error = yield* service
      .open({
        threadId: ThreadId.make("boot-failure"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip);
    expect(error._tag).toBe("DeviceBootError");
    expect(error.message).toContain(message);
    expect(error.message).toContain(diagnostic);
    expect((yield* service.state).bootingDevices).toEqual([]);
  }),
);

it.effect("stops the emulator its failed boot left running", () =>
  Effect.gen(function* () {
    // The hub reports this when its wait for adb fails while the emulator it spawned keeps running.
    const { service, requests } = yield* fixture(Effect.void, {
      error: "Failed while waiting for Pixel_API_35 to come online",
      serial: "emulator-5554",
      errors: [{ message: "[android-utils] Failed to run `avdmanager list avd`:" }],
    });
    yield* service.configure({ enabled: true });
    const error = yield* service
      .open({
        threadId: ThreadId.make("boot-left-running"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip);
    expect(error._tag).toBe("DeviceBootError");
    expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(true);
  }),
);

it.effect.each(["shutdown", "close"] as const)(
  "%s releases iOS capture and the session's launcher so reopening uses a fresh session",
  (operation) =>
    Effect.gen(function* () {
      const deviceId = DeviceId.make("11111111-1111-1111-1111-111111111111");
      const threadId = ThreadId.make("capture-recovery");
      let booted = true;
      let capture: number | null = null;
      let generation = 0;
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators: [
                  {
                    id: deviceId,
                    name: "iPhone",
                    platform: "ios",
                    version: "26",
                    physical: false,
                    booted,
                  },
                ],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api/start") capture ??= ++generation;
          else if (path === "/vendor/serve-sim/grid/api/shutdown") {
            if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
            expect(decodeJson(new TextDecoder().decode(request.body.body))).toEqual({
              udid: deviceId,
            });
            capture = null;
            booted = false;
          } else if (path === "/api/devices/shutdown") {
            // This route powers off without releasing serve-sim's cached capture.
            booted = false;
          } else if (path === "/api/devices/boot") booted = true;
          else throw new Error(`Unexpected hub path: ${path}`);
          return HttpClientResponse.fromWeb(request, Response.json({ ok: true, id: deviceId }));
        }),
      );
      const run = () => Effect.succeed({ code: 0, stdout: "", stderr: "" });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Simulator host",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const launchers = new Set(["t3-from-a-previous-run"]);
      const released: Array<[string, boolean]> = [];
      // Whether the device was still on when each session was released.
      const releasedWhileBooted: Array<boolean> = [];
      let pauseBind: { entered: Deferred.Deferred<void>; proceed: Deferred.Deferred<void> } | null =
        null;
      const service = yield* DeviceService.makeWithHosts(
        new Map([[host.id, host]]),
        undefined,
        undefined,
        undefined,
        {
          bind: ({ session }) =>
            Effect.gen(function* () {
              if (pauseBind) {
                yield* Deferred.succeed(pauseBind.entered, undefined);
                yield* Deferred.await(pauseBind.proceed);
              }
              launchers.add(session);
              return session;
            }),
          prune: (live) =>
            Effect.sync(() => {
              for (const session of launchers) if (!live.has(session)) launchers.delete(session);
            }),
          // Records whether the launcher still existed, since its close runs through it.
          release: (launcher) =>
            Effect.sync(() => {
              released.push([launcher, launchers.has(launcher)]);
              releasedWhileBooted.push(booted);
            }),
        },
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(launchers).toEqual(new Set());
      const input = { threadId, deviceId, platform: "ios" as const };
      const other = { ...input, threadId: ThreadId.make("capture-recovery-other") };
      const target = (thread: ThreadId) => ({
        threadId: thread,
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId,
      });
      const bind = Effect.fnUntraced(function* (open: typeof input) {
        yield* service.open(open);
        yield* service.agentLauncher({ ...target(open.threadId), targetArgs: [] });
        return yield* agentDeviceSession(open.threadId, LOCAL_DEVICE_HOST_ID, deviceId);
      }, Effect.provide(NodeCrypto.layer));
      const session = yield* bind(input);
      // A thread that only has the device in its panel has no agent-device session to claim it.
      yield* service.open(other);
      expect(yield* service.agentClaims(target(threadId))).toEqual([]);
      yield* bind(other);
      expect((yield* service.agentClaims(target(threadId))).map((claim) => claim.threadId)).toEqual(
        [other.threadId],
      );
      expect(capture).toBe(1);
      expect(launchers.size).toBe(2);
      if (operation === "shutdown") yield* service.shutdown(input);
      else yield* service.close({ threadId, deviceId, shutdown: true });
      expect(capture).toBeNull();
      expect((yield* service.state).sessions).toEqual([]);
      expect(launchers).toEqual(new Set());
      // Retiring a session ends its agent-device session too, which releases the device claim.
      // Powering the device off retires the other thread's session on it as well.
      const firstOther = yield* agentDeviceSession(
        other.threadId,
        LOCAL_DEVICE_HOST_ID,
        deviceId,
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(new Set(released.map(([launcher]) => launcher))).toEqual(
        new Set([session, firstOther]),
      );
      expect(released.every(([, existed]) => existed)).toBe(true);
      // agent-device can close the session's app only while the device is on.
      expect(releasedWhileBooted).toEqual([true, true]);
      // A device_open that was still preparing when the close landed.
      expect(yield* service.agentLauncher({ ...target(threadId), targetArgs: [] })).toEqual(
        Option.none(),
      );
      expect(launchers).toEqual(new Set());
      expect(yield* bind(input)).toBe(session);
      // Reopening the same device ends nothing.
      expect(released).toHaveLength(2);
      expect(capture).toBe(2);
      expect((yield* service.state).sessions).toHaveLength(1);
      const otherSession = yield* bind(other);
      yield* service.close({ threadId: other.threadId });
      expect(launchers).toEqual(new Set([session]));
      expect(released.slice(2)).toEqual([[otherSession, true]]);
      expect(otherSession).not.toBe(session);
      // A caller interrupted after retirement committed, while a bind holds the launcher lock.
      pauseBind = { entered: yield* Deferred.make<void>(), proceed: yield* Deferred.make<void>() };
      const binding = yield* Effect.forkChild(
        service.agentLauncher({ ...target(threadId), targetArgs: [] }),
      );
      yield* Deferred.await(pauseBind.entered);
      const updates = yield* service.subscribe;
      const retiring = yield* Effect.forkChild(
        operation === "shutdown" ? service.shutdown(input) : service.close({ threadId }),
      );
      expect((yield* PubSub.take(updates)).sessions).toEqual([]);
      yield* service.refreshHosts;
      expect((yield* service.state).sessions).toEqual([]);
      yield* Effect.sync(() => retiring.interruptUnsafe());
      yield* Deferred.succeed(pauseBind.proceed, undefined);
      yield* Fiber.join(binding);
      yield* Fiber.await(retiring);
      expect(launchers).toEqual(new Set());
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect.each([{ hubReports: "off", outcome: "succeeds" }] as const)(
  "iOS shutdown $outcome when serve-sim rejects it and the hub reports the simulator $hubReports",
  ({ hubReports, outcome }) =>
    Effect.gen(function* () {
      const deviceId = DeviceId.make("22222222-2222-2222-2222-222222222222");
      const paths: string[] = [];
      let listed: "booted" | "off" | "missing" = "booted";
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          paths.push(path);
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators:
                  listed === "missing"
                    ? []
                    : [
                        {
                          id: deviceId,
                          name: "iPhone",
                          platform: "ios",
                          version: "26",
                          physical: false,
                          booted: listed === "booted",
                        },
                      ],
                errors: listed === "missing" ? [{ message: "simctl list failed" }] : [],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api/shutdown") {
            // serve-sim runs `simctl shutdown` bare and returns its failure as-is.
            listed = hubReports;
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { ok: false, error: "Unable to shutdown device in current state: Shutdown" },
                { status: 500 },
              ),
            );
          }
          throw new Error(`Unexpected hub path: ${path}`);
        }),
      );
      const run = () => Effect.succeed({ code: 0, stdout: "", stderr: "" });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Simulator host",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]])).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      yield* service.list;
      const exit = yield* Effect.exit(service.shutdown({ deviceId, platform: "ios" }));
      expect(paths.filter((path) => path.endsWith("shutdown"))).toEqual([
        "/vendor/serve-sim/grid/api/shutdown",
      ]);
      if (outcome === "succeeds") {
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(
          (yield* service.state).devices.find((device) => device.id === deviceId)?.booted,
        ).toBe(false);
      } else {
        expect(Exit.isFailure(exit)).toBe(true);
        expect(
          (yield* service.state).devices.find((device) => device.id === deviceId)?.booted,
        ).toBe(true);
      }
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

describe("Android close with shutdown", () => {
  const openEmulator = Effect.fn("openEmulator")(function* () {
    const harness = yield* fixture();
    yield* harness.service.configure({ enabled: true });
    const threadId = ThreadId.make("android-close");
    const session = yield* harness.service.open({
      threadId,
      deviceId: "Pixel_API_35",
      platform: "android",
    });
    expect(session.deviceId).toBe("emulator-5554");
    return { ...harness, threadId };
  });

  it.effect("closes the session on a retry once the emulator has exited", () =>
    Effect.gen(function* () {
      const { service, connection, endDevice, threadId } = yield* openEmulator();
      // The hub's `adb emu kill` fails once the serial is gone, so every attempt is rejected.
      connection.failShutdown = true;
      const first = yield* Effect.exit(service.close({ threadId, shutdown: true }));
      expect(Exit.isFailure(first)).toBe(true);
      expect((yield* service.state).sessions).toHaveLength(1);

      endDevice();
      yield* service.close({ threadId, shutdown: true });
      expect((yield* service.state).sessions).toEqual([]);
    }),
  );
});

it.effect.each([LOCAL_DEVICE_HOST_ID])(
  "retains hub inventory on %s when AVD enumeration fails and recovers on retry",
  (hostId) =>
    Effect.gen(function* () {
      let enumeration = { code: 1, stdout: "private stdout", stderr: "private stderr" };
      const run = () => Effect.sync(() => enumeration);
      const hubDevices = [
        { id: "iphone", name: "iPhone", platform: "ios", physical: false },
        { id: "phone", name: "Pixel", platform: "android", physical: true },
        { id: "emulator-5554", name: "Running_AVD", platform: "android", physical: false },
      ].map((device) => ({ ...device, booted: true, version: "test" }));
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json({ simulators: hubDevices.slice(0, 1), emulators: hubDevices.slice(1) }),
          ),
        ),
      );
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: hostId,
        label: "Test device host",
        summary: Effect.succeed({
          id: hostId,
          kind: hostId === LOCAL_DEVICE_HOST_ID ? "local" : "ssh",
          label: "Test device host",
          platforms: [{ platform: "android", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stop: Effect.void,
        stopAgent: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[hostId, host]])).pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(HttpClient.HttpClient, http),
      );

      const incomplete = yield* service.list;
      expect(incomplete.devices).toEqual(hubDevices.map((device) => ({ ...device, hostId })));
      expect(incomplete.hostStatuses[hostId]).toEqual({
        status: "ready",
        androidDiscoveryIncomplete: true,
        detail:
          "Could not list Android virtual devices (emulator -list-avds, exit code 1). Discovered devices remain available.",
      });
      if (hostId === LOCAL_DEVICE_HOST_ID) {
        expect(incomplete.hostStatusDetail).toBe(incomplete.hostStatuses[hostId]?.detail);
      }

      enumeration = { code: 0, stdout: "Running_AVD\r\nStopped_AVD\nStopped_AVD\n", stderr: "" };
      const recovered = yield* service.retryHost(hostId);
      expect(recovered.devices).toEqual([
        ...hubDevices.map((device) => ({ ...device, hostId })),
        {
          hostId,
          id: "Stopped_AVD",
          name: "Stopped_AVD",
          platform: "android",
          version: "Android",
          booted: false,
          physical: false,
        },
      ]);
      expect(recovered.hostStatuses[hostId]).toEqual({ status: "ready" });
      if (hostId === LOCAL_DEVICE_HOST_ID) expect(recovered.hostStatusDetail).toBeUndefined();
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect(
  "manual updates install only the selected tool without enabling access or starting helpers",
  () =>
    Effect.gen(function* () {
      const installed: string[] = [];
      const { service, starts, agentStarts, requests } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        (tool) =>
          Effect.sync(() => {
            installed.push(tool);
          }),
      );
      const before = yield* service.state;
      const state = yield* service.updateTool("agent");
      expect(installed).toEqual(["agent"]);
      expect(state.supportsToolUpdate).toBe(true);
      expect(state.hostStatus).toBe(before.hostStatus);
      expect(state.agentAccessEnabled).toBe(before.agentAccessEnabled);
      expect(state.revision).toBeGreaterThan(before.revision);
      expect(starts).toEqual([]);
      expect(agentStarts).toEqual([]);
      expect(requests).toEqual([]);
      yield* service.updateTool("hub");
      expect(installed).toEqual(["agent", "hub"]);
    }),
);

it.effect("reconciles SSH host settings without publishing no-op changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-reconcile-" });
    const settings = yield* ServerSettings.ServerSettingsService;
    // Each change is acknowledged after reconciliation consumed it, so no-ops are observable.
    const changes = yield* Queue.unbounded<{ value: Settings; done: Deferred.Deferred<void> }>();
    const removedFiles: string[] = [];
    const localHost: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "This machine",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        label: "Local",
        kind: "local",
        platforms: [],
        hubInstalled: false,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
      current: Effect.succeed(null),
      ensureReady: () => Effect.die("Unexpected device launch"),
      ensureAgentReady: () => Effect.die("Unexpected agent launch"),
      stop: Effect.void,
      stopAgent: Effect.void,
    };
    const service = yield* DeviceService.make.pipe(
      Effect.provideService(DeviceHost.DeviceHost, localHost),
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(changes).pipe(
            Stream.flatMap(({ value, done }) =>
              Stream.make(value).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
        ),
      }),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          remove: (file) => Effect.sync(() => void removedFiles.push(file)),
        }),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("Unexpected helper launch"),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected HTTP request")),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.make(new TextEncoder().encode("hostname 192.0.2.1\nport 22\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          ),
        ),
      ),
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
    );
    const update = Effect.fnUntraced(function* (deviceHosts: ReadonlyArray<SshDeviceHostConfig>) {
      const value = yield* settings.updateSettings({ deviceHosts: [...deviceHosts] });
      const done = yield* Deferred.make<void>();
      yield* Queue.offer(changes, { value, done });
      yield* Deferred.await(done);
      return yield* service.state;
    });

    const initial = yield* service.state;
    expect(yield* update([])).toEqual(initial);

    const host: SshDeviceHostConfig = {
      kind: "ssh",
      id: "remote",
      label: "Remote",
      target: "remote-fixture",
    };
    const added = yield* update([host]);
    expect(added.hosts.map((entry) => entry.id)).toEqual([LOCAL_DEVICE_HOST_ID, host.id]);
    expect(yield* update([{ ...host }])).toEqual(added);

    yield* service.setHostStatus(host.id, { status: "failed", detail: "stale" });
    const removed = yield* update([]);
    expect(removed.hosts.map((entry) => entry.id)).toEqual([LOCAL_DEVICE_HOST_ID]);
    expect(removed.hostStatuses[host.id]).toBeUndefined();
    expect(removedFiles).toHaveLength(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(),
        layerSecretResolver,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect.each(["exit"] as const)("a failed tool update reports a safe %s failure", (failure) =>
  Effect.gen(function* () {
    const host: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "This machine",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        kind: "local",
        label: "Test server",
        platforms: [],
        hubInstalled: false,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
      ensureReady: () => Effect.die("Updating a tool does not start the hub"),
      ensureAgentReady: () => Effect.die("Updating a tool does not start the agent"),
      current: Effect.succeed(null),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
    const npmFailure = {
      code: ChildProcessSpawner.ExitCode(243),
      stdout: "",
      stderr: "npm error EACCES https://private:credential@registry.example.test/expo-device-hub",
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    };
    const service = yield* DeviceService.make.pipe(
      Effect.provideService(DeviceHost.DeviceHost, host),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: ({ command, args }) =>
          failure === "exit"
            ? Effect.succeed(npmFailure)
            : Effect.fail(
                new ProcessRunner.ProcessSpawnError({
                  command,
                  argumentCount: args.length,
                  cause: PlatformError.systemError({
                    _tag: "NotFound",
                    module: "ChildProcess",
                    method: "spawn",
                    description: "private diagnostic text",
                  }),
                }),
              ),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Updating a tool makes no hub requests")),
      ),
    );

    const error = yield* service.updateTool("hub").pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "DeviceOperationError",
      reason: failure === "exit" ? "command_failed" : "package_manager_missing",
    });
    expect(error.message).toBe(
      failure === "exit"
        ? "Device update device tool failed: The device command failed (exit code 243)."
        : "Device update device tool failed: Device support needs npm, which is not on the T3 server's PATH. Install npm (it comes with Node.js from nodejs.org), restart mTalk, then retry.",
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ enableDeviceSupport: true }),
        layerSecretResolver,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-update-" }),
        NodeCrypto.layer,
        NetService.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

describe("agent session release on close", () => {
  const openClaim = (
    service: DeviceService.DeviceService["Service"],
    threadId: ThreadId,
    deviceId = "Pixel_API_35",
  ) => service.open({ threadId, deviceId, platform: "android" });

  it.effect("releases only the caller's session, keeps the device booted, and is idempotent", () =>
    Effect.gen(function* () {
      const { service, closedSessions, requests } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("closing");
      const other = ThreadId.make("other");
      const session = yield* openClaim(service, threadId);
      yield* openClaim(service, other, session.deviceId);
      yield* service.close({ threadId, deviceId: session.deviceId });
      yield* service.close({ threadId, deviceId: session.deviceId });
      const name = yield* agentDeviceSession(threadId, session.hostId, session.deviceId).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      expect(closedSessions).toEqual([
        {
          jsonrpc: "2.0",
          id: name,
          method: "agent_device.command",
          params: { command: "close", session: name, positionals: [], flags: {} },
        },
      ]);
      const state = yield* service.state;
      expect(state.sessions.map((entry) => entry.threadId)).toEqual([other]);
      expect(state.devices.find((entry) => entry.id === session.deviceId)?.booted).toBe(true);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(false);
    }),
  );

  it.effect.each(["reject"] as const)("retains retryable state on %s", (failure) =>
    Effect.gen(function* () {
      let fail = true;
      const { service, requests, closedSessions } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        { onClose: Effect.sync(() => (fail ? failure : "ok")) },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("retry");
      yield* openClaim(service, threadId);
      const exit = yield* Effect.exit(service.close({ threadId, shutdown: true }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect((yield* service.state).sessions).toHaveLength(1);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(false);
      fail = false;
      yield* service.close({ threadId });
      expect((yield* service.state).sessions).toHaveLength(0);
      expect(closedSessions).toHaveLength(2);
    }),
  );

  it.effect.each([true])("accepts a missing agent session, shutdown=%s", (shutdown) =>
    Effect.gen(function* () {
      const { service, requests } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        { onClose: Effect.succeed("missing") },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("no-claim");
      yield* openClaim(service, threadId);
      yield* service.close({ threadId, shutdown });
      expect((yield* service.state).sessions).toHaveLength(0);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(shutdown);
    }),
  );

  it.effect("keeps an idle claim whose thread resumed while its release waited for the lock", () =>
    Effect.gen(function* () {
      const { service, closedSessions } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const holder = ThreadId.make("holder");
      const claim = yield* openClaim(service, holder);
      const running = yield* Ref.make(false);
      const reads = yield* Ref.make(0);
      const idle = Ref.update(reads, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(running)),
        Effect.map((isRunning) => !isRunning),
      );
      const locked = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const blocker = yield* service
        .withLifecycleLock(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const releasing = yield* service.releaseIdleClaim(claim, idle).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      // The release is parked on the lock without having judged the holder yet.
      expect(yield* Ref.get(reads)).toBe(0);
      yield* Ref.set(running, true);
      yield* Deferred.succeed(unlock, undefined);
      yield* Fiber.join(blocker);
      expect(yield* Fiber.join(releasing)).toBe(false);
      expect((yield* service.state).sessions).toEqual([claim]);
      expect(closedSessions).toEqual([]);

      yield* service.close({ threadId: holder });
      const reopened = yield* openClaim(service, holder, claim.deviceId);
      // A stale close targeting the prior openedAt does not retire the reopened session.
      yield* service.close({
        threadId: holder,
        hostId: claim.hostId,
        deviceId: claim.deviceId,
        openedAt: claim.openedAt,
      });
      expect((yield* service.state).sessions).toEqual([reopened]);
      // A superseded caller cannot evict a live holder after its own session closed.
      const caller = ThreadId.make("superseded-caller");
      const callerSession = yield* openClaim(service, caller, claim.deviceId);
      // Reciprocal concurrent UI closes leave exactly one session live.
      const firstReciprocal = yield* Effect.forkChild(
        service.close({
          threadId: holder,
          hostId: claim.hostId,
          deviceId: claim.deviceId,
          openedAt: reopened.openedAt,
          requester: { threadId: caller, openedAt: callerSession.openedAt },
        }),
      );
      const secondReciprocal = yield* Effect.forkChild(
        service.close({
          threadId: caller,
          hostId: claim.hostId,
          deviceId: claim.deviceId,
          openedAt: callerSession.openedAt,
          requester: { threadId: holder, openedAt: reopened.openedAt },
        }),
      );
      yield* Fiber.join(firstReciprocal);
      yield* Fiber.join(secondReciprocal);
      expect((yield* service.state).sessions).toHaveLength(1);
      const winner = (yield* service.state).sessions[0]!;
      const loserSession = winner === reopened ? callerSession : reopened;
      yield* Ref.set(running, false);
      expect(yield* service.releaseIdleClaim(winner, idle, loserSession)).toBe(false);
      expect((yield* service.state).sessions).toEqual([winner]);
      // A claim read before a reopen does not release the reopened session.
      expect(yield* service.releaseIdleClaim(claim, idle)).toBe(false);
      // Abandoning a failed open retires only that exact session identity and clears its claim.
      const failedOpen = yield* service.open(
        { threadId: loserSession.threadId, deviceId: claim.deviceId, platform: "android" },
        { agentClaim: true },
      );
      expect(
        (yield* service.agentClaims({
          threadId: winner.threadId,
          hostId: claim.hostId,
          deviceId: claim.deviceId,
        })).map((entry) => entry.threadId),
      ).toEqual([failedOpen.threadId]);
      yield* service.abandonSession(failedOpen);
      expect(
        yield* service.agentClaims({
          threadId: winner.threadId,
          hostId: claim.hostId,
          deviceId: claim.deviceId,
        }),
      ).toEqual([]);
      expect((yield* service.state).sessions).toEqual([winner]);
      expect(yield* service.releaseIdleClaim(winner, idle)).toBe(true);
      expect((yield* service.state).sessions).toEqual([]);
      expect(closedSessions).toHaveLength(4);
    }),
  );

  it.effect(
    "reaps orphaned t3-* daemon sessions on the target device without touching live, in-flight, or external claims",
    () =>
      Effect.gen(function* () {
        const activeHolder = ThreadId.make("active-holder");
        const reclaimingHolder = ThreadId.make("reclaiming-holder");
        const inFlightHolder = ThreadId.make("in-flight-holder");
        const caller = ThreadId.make("caller");
        const deviceId = DeviceId.make("emulator-5554");
        const activeName = yield* agentDeviceSession(
          activeHolder,
          LOCAL_DEVICE_HOST_ID,
          deviceId,
        ).pipe(Effect.provide(NodeCrypto.layer));
        const reclaimingName = yield* agentDeviceSession(
          reclaimingHolder,
          LOCAL_DEVICE_HOST_ID,
          deviceId,
        ).pipe(Effect.provide(NodeCrypto.layer));
        const inFlightName = yield* agentDeviceSession(
          inFlightHolder,
          LOCAL_DEVICE_HOST_ID,
          deviceId,
        ).pipe(Effect.provide(NodeCrypto.layer));
        const callerName = yield* agentDeviceSession(caller, LOCAL_DEVICE_HOST_ID, deviceId).pipe(
          Effect.provide(NodeCrypto.layer),
        );
        const { service, closedSessions } = yield* fixture(
          Effect.void,
          undefined,
          false,
          undefined,
          false,
          undefined,
          {
            daemonSessions: [
              { name: "t3-orphan-restart", device_udid: deviceId },
              { name: activeName, device_udid: deviceId },
              { name: reclaimingName, device_udid: deviceId },
              { name: inFlightName, device_udid: deviceId },
              { name: callerName, device_udid: deviceId },
              { name: "external-cli-session", device_udid: deviceId },
              { name: "t3-other-device-orphan", device_udid: "OTHER-UDID" },
            ],
            launchers: {
              bind: ({ session }) => Effect.succeed(session),
              prune: () => Effect.void,
            },
          },
        );
        yield* service.configure({ enabled: true, agentAccessEnabled: true });
        const opened = yield* openClaim(service, activeHolder);
        yield* service.agentTarget({
          threadId: activeHolder,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: opened.deviceId,
        });
        yield* service.agentLauncher({
          threadId: activeHolder,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: opened.deviceId,
          targetArgs: [],
        });
        // A thread mid-device_open (before agentLauncher binds) must not have its daemon session reaped.
        yield* service.open(
          { threadId: reclaimingHolder, deviceId: opened.deviceId, platform: "android" },
          { agentClaim: true },
        );
        expect(
          (yield* service.agentClaims({
            threadId: caller,
            hostId: LOCAL_DEVICE_HOST_ID,
            deviceId: opened.deviceId,
          })).map((claim) => claim.threadId),
        ).toEqual([activeHolder, reclaimingHolder]);
        // A thread paused inside protectAgentClaim (before open even publishes) is kept intact and reported as contention.
        const entered = yield* Deferred.make<void>();
        const releasePause = yield* Deferred.make<void>();
        const inFlight = yield* service
          .protectAgentClaim(
            {
              threadId: inFlightHolder,
              hostId: LOCAL_DEVICE_HOST_ID,
              deviceId: opened.deviceId,
            },
            () =>
              Deferred.succeed(entered, undefined).pipe(
                Effect.andThen(Deferred.await(releasePause)),
              ),
          )
          .pipe(Effect.forkChild);
        yield* Deferred.await(entered);
        const released = yield* service.releaseOrphanedClaims({
          threadId: caller,
          hostId: LOCAL_DEVICE_HOST_ID,
          deviceId: opened.deviceId,
        });
        yield* Deferred.succeed(releasePause, undefined);
        yield* Fiber.join(inFlight);
        expect(released).toEqual({
          released: 1,
          failed: 0,
          listFailed: false,
          inFlightContention: 1,
        });
        expect(closedSessions).toEqual([
          {
            jsonrpc: "2.0",
            id: "t3-orphan-restart",
            method: "agent_device.command",
            params: { command: "close", session: "t3-orphan-restart", positionals: [], flags: {} },
          },
        ]);
      }),
  );
});

describe("locating a device id across hosts", () => {
  const threadId = ThreadId.make("thread-locate");
  const thisMachine = { id: LOCAL_DEVICE_HOST_ID, label: "This machine" };
  const macMini = { id: "mac-mini", label: "Mac Mini" };
  const listingHost = (
    host: { readonly id: string; readonly label: string },
    ids: ReadonlyArray<string | { readonly id: string; readonly name: string }>,
    options?: {
      readonly list?: (
        defaultList: DeviceHost.DeviceOperations["list"],
      ) => DeviceHost.DeviceOperations["list"];
      readonly ensureAgentReady?: DeviceHost.DeviceHost["Service"]["ensureAgentReady"];
    },
  ): DeviceHost.DeviceHost["Service"] => {
    const devices = ids.map((entry) => ({
      ...(typeof entry === "string" ? { id: entry, name: entry } : entry),
      platform:
        typeof entry !== "string" || entry.startsWith("Pixel")
          ? ("android" as const)
          : ("ios" as const),
      version: "test",
      booted: true,
      physical: false,
    }));
    const defaultList: DeviceHost.DeviceOperations["list"] = Effect.succeed({
      devices,
      detail: undefined,
    });
    const ready: DeviceHost.DeviceHostReady = {
      nodePath: process.execPath,
      hub: { origin: "http://device.test" },
      devices: {
        list: options?.list ? options.list(defaultList) : defaultList,
        boot: (device) => Effect.succeed(device.id),
        attach: () => Effect.void,
        shutdown: () => Effect.void,
        screenshot: () => Effect.succeed(new Uint8Array()),
      },
      // Opening an emulator checks its host for ffmpeg's H.264 encoder.
      run: () => Effect.succeed({ code: 0, stdout: " V....D libx264", stderr: "" }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    return {
      ...host,
      summary: Effect.succeed({
        ...host,
        kind: host.id === LOCAL_DEVICE_HOST_ID ? "local" : "ssh",
        platforms: [
          { platform: "ios", available: true },
          { platform: "android", available: true },
        ],
        hubInstalled: true,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady:
        options?.ensureAgentReady ?? (() => Effect.die("Agent access is not used in this test")),
      current: Effect.succeed(ready),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
  };
  const withHosts = <A, E>(
    hosts: ReadonlyArray<DeviceHost.DeviceHost["Service"]>,
    test: (service: DeviceService.DeviceService["Service"]) => Effect.Effect<A, E>,
    settings: Parameters<typeof ServerSettings.layerTest>[0] = { enableDeviceSupport: true },
  ) =>
    Effect.gen(function* () {
      const service = yield* DeviceService.makeWithHosts(
        new Map(hosts.map((host) => [host.id, host] as const)),
      ).pipe(Effect.provide(NodeCrypto.layer));
      return yield* test(service);
    }).pipe(Effect.provide(ServerSettings.layerTest(settings)), Effect.scoped);
  // An Android AVD name, like Pixel_10 here, can exist on two hosts.
  const withTwoHosts = <A, E>(
    test: (service: DeviceService.DeviceService["Service"]) => Effect.Effect<A, E>,
  ) =>
    withHosts(
      [listingHost(thisMachine, ["Pixel_10"]), listingHost(macMini, ["MAC-UDID", "Pixel_10"])],
      (service) => service.list.pipe(Effect.flatMap(() => test(service))),
    );
  const open = (
    service: DeviceService.DeviceService["Service"],
    hostId: string,
    deviceId: string,
    thread = threadId,
  ) =>
    service.open({
      threadId: thread,
      hostId,
      deviceId: DeviceId.make(deviceId),
      platform: deviceId.startsWith("Pixel") ? "android" : "ios",
    });

  it.effect("finds a device id that exists only on another host", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const located = yield* service.locateDevice({ deviceId: DeviceId.make("MAC-UDID") });
        expect(Option.getOrUndefined(located)).toMatchObject({
          hostId: "mac-mini",
          id: "MAC-UDID",
        });
      }),
    ),
  );

  it.effect("refuses a device id that exists on two hosts and names both", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const error = yield* service
          .locateDevice({ deviceId: DeviceId.make("Pixel_10") })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "DeviceHostAmbiguousError", deviceId: "Pixel_10" });
        expect(error.hosts).toHaveLength(2);
        expect(error.hosts).toEqual(expect.arrayContaining([thisMachine, macMini]));
      }),
    ),
  );

  it.effect(
    "finds a running emulator by the AVD name it was opened with on local and remote hosts",
    () =>
      withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }]),
          listingHost(macMini, [{ id: "emulator-5556", name: "Remote_Fold" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({ deviceId: DeviceId.make("Medium_Phone") }),
              ),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({
                  deviceId: DeviceId.make("Remote_Fold"),
                  hostId: "mac-mini",
                }),
              ),
            ).toMatchObject({ hostId: "mac-mini", id: "emulator-5556" });
          }),
      ),
  );

  it.effect("opens a running emulator by its AVD name when it booted before open refreshed", () =>
    withHosts(
      [listingHost(macMini, [{ id: "emulator-5554", name: "T3_Agent_Fold_API37" }])],
      (service) =>
        Effect.gen(function* () {
          const opened = yield* service.open({
            threadId,
            hostId: "mac-mini",
            deviceId: DeviceId.make("T3_Agent_Fold_API37"),
            platform: "android",
          });
          expect(opened).toMatchObject({
            hostId: "mac-mini",
            deviceId: "emulator-5554",
            platform: "android",
          });
        }),
    ),
  );

  it.effect("does not guess between two emulators running the same AVD", () =>
    withHosts(
      [
        listingHost(thisMachine, [
          { id: "emulator-5554", name: "Medium_Phone" },
          { id: "emulator-5556", name: "Medium_Phone" },
        ]),
        listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          const deviceId = DeviceId.make("Medium_Phone");
          expect(yield* service.locateDevice({ deviceId }).pipe(Effect.flip)).toMatchObject({
            _tag: "DeviceHostAmbiguousError",
          });
          expect(yield* service.locateDevice({ deviceId, hostId: LOCAL_DEVICE_HOST_ID })).toEqual(
            Option.none(),
          );
          expect(
            Option.getOrUndefined(yield* service.locateDevice({ deviceId, hostId: "mac-mini" })),
          ).toMatchObject({ hostId: "mac-mini", id: "emulator-5554" });
          expect(
            yield* service
              .open({
                threadId,
                hostId: LOCAL_DEVICE_HOST_ID,
                deviceId,
                platform: "android",
              })
              .pipe(Effect.flip),
          ).toMatchObject({ _tag: "DeviceNotFoundError" });
        }),
    ),
  );

  it.effect("prefers a listed id to another host's emulator running that AVD", () =>
    withHosts(
      [
        listingHost(thisMachine, [{ id: "Medium_Phone", name: "Medium_Phone" }]),
        listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          const deviceId = DeviceId.make("Medium_Phone");
          expect(Option.getOrUndefined(yield* service.locateDevice({ deviceId }))).toMatchObject({
            hostId: LOCAL_DEVICE_HOST_ID,
            id: "Medium_Phone",
          });
          expect(
            Option.getOrUndefined(yield* service.locateDevice({ deviceId, hostId: "mac-mini" })),
          ).toMatchObject({ hostId: "mac-mini", id: "emulator-5554" });
        }),
    ),
  );

  it.effect(
    "reports a failed device list before matching another host or an AVD name, even after a readiness check",
    () => {
      let listed = false;
      return withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              Effect.suspend(() => {
                if (!listed) {
                  listed = true;
                  return defaultList;
                }
                return Effect.fail(
                  new DeviceOperationError({
                    operation: "list devices",
                    reason: "request_failed",
                    cause: null,
                  }),
                );
              }),
          }),
          listingHost(macMini, ["MAC-UDID", { id: "emulator-5554", name: "Medium_Phone" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            yield* service.list;
            // A successful readiness check without a new listing must not erase the failed listing.
            yield* service.readiness(LOCAL_DEVICE_HOST_ID);
            for (const input of [
              { deviceId: DeviceId.make("MAC-UDID"), hostId: LOCAL_DEVICE_HOST_ID },
              { deviceId: DeviceId.make("Medium_Phone") },
            ]) {
              expect(yield* service.locateDevice(input).pipe(Effect.flip)).toMatchObject({
                _tag: "DeviceListFailedError",
                hosts: [{ id: LOCAL_DEVICE_HOST_ID }],
              });
            }
          }),
      );
    },
  );

  it.effect("does not treat an agent-readiness failure as a failed device listing", () =>
    withHosts(
      [
        listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
          ensureAgentReady: () =>
            Effect.fail(
              new DeviceHost.DeviceHostError({
                hostId: LOCAL_DEVICE_HOST_ID,
                step: "agent",
                cause: new Error("agent daemon down"),
              }),
            ),
        }),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          yield* service.agentReadinessIfSupported(LOCAL_DEVICE_HOST_ID).pipe(Effect.ignore);
          yield* service.retryHost(LOCAL_DEVICE_HOST_ID);
          expect(
            Option.getOrUndefined(
              yield* service.locateDevice({ deviceId: DeviceId.make("Medium_Phone") }),
            ),
          ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
        }),
      { enableDeviceSupport: true, enableAgentDeviceAccess: true },
    ),
  );

  it.effect(
    "records listing failures from open and preserves them if agent configuration fails",
    () => {
      let failList = false;
      return withHosts(
        [
          listingHost(thisMachine, [], {
            list: (defaultList) =>
              Effect.suspend(() =>
                failList
                  ? Effect.fail(
                      new DeviceOperationError({
                        operation: "list",
                        reason: "request_failed",
                        cause: null,
                      }),
                    )
                  : defaultList,
              ),
            ensureAgentReady: () =>
              Effect.fail(
                new DeviceHost.DeviceHostError({
                  hostId: LOCAL_DEVICE_HOST_ID,
                  step: "agent",
                  cause: new Error("agent daemon down"),
                }),
              ),
          }),
          listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            failList = true;
            expect(
              yield* service
                .open({
                  threadId,
                  hostId: LOCAL_DEVICE_HOST_ID,
                  deviceId: DeviceId.make("Medium_Phone"),
                  platform: "android",
                })
                .pipe(Effect.flip),
            ).toMatchObject({ _tag: "DeviceOperationError", operation: "list" });
            yield* service.configure({ agentAccessEnabled: true }).pipe(Effect.ignore);
            expect(
              yield* service
                .locateDevice({ deviceId: DeviceId.make("Medium_Phone") })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: [{ id: LOCAL_DEVICE_HOST_ID }],
            });
          }),
      );
    },
  );

  it.effect(
    "finds a running Android AVD when only iOS discovery is incomplete, and still guards true misses and Android failures",
    () =>
      withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              defaultList.pipe(
                Effect.map((result) => ({
                  ...result,
                  detail: simctlMessage,
                  incompletePlatforms: ["ios"] as const,
                })),
              ),
          }),
          listingHost(macMini, [], {
            list: () =>
              Effect.succeed({
                devices: [],
                detail: undefined,
                androidDiscoveryIncomplete: true,
              }),
          }),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({
                  deviceId: DeviceId.make("Medium_Phone"),
                  hostId: LOCAL_DEVICE_HOST_ID,
                }),
              ),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
            expect(
              yield* service
                .locateDevice({
                  deviceId: DeviceId.make("Missing_iPhone"),
                  hostId: LOCAL_DEVICE_HOST_ID,
                })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: [{ id: LOCAL_DEVICE_HOST_ID, detail: simctlMessage }],
            });
            expect(
              yield* service
                .locateDevice({ deviceId: DeviceId.make("Medium_Phone") })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: expect.arrayContaining([
                expect.objectContaining({
                  id: macMini.id,
                  detail: "Device listing was incomplete.",
                }),
              ]),
            });
          }),
      ),
  );

  it.effect(
    "does not open a retained emulator by AVD name after an incomplete Android listing, while exact id still works",
    () => {
      let incomplete = false;
      return withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              Effect.suspend((): DeviceHost.DeviceOperations["list"] =>
                incomplete
                  ? Effect.succeed({
                      devices: [],
                      detail: "adb devices timed out",
                      incompletePlatforms: ["android"] as const,
                    })
                  : defaultList,
              ),
          }),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            incomplete = true;
            expect(
              yield* service
                .open({
                  threadId,
                  hostId: LOCAL_DEVICE_HOST_ID,
                  deviceId: DeviceId.make("Medium_Phone"),
                  platform: "android",
                })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceOperationError",
              operation: "list",
              reason: "request_failed",
              cause: {
                _tag: "DeviceListFailedError",
                deviceId: "Medium_Phone",
                hosts: [{ id: LOCAL_DEVICE_HOST_ID, detail: "adb devices timed out" }],
              },
            });
            expect(
              yield* service.open({
                threadId,
                hostId: LOCAL_DEVICE_HOST_ID,
                deviceId: DeviceId.make("emulator-5554"),
                platform: "android",
              }),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, deviceId: "emulator-5554" });
          }),
      );
    },
  );

  it.effect("finds an open device by id on whichever host it is on", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        yield* open(service, "mac-mini", "MAC-UDID");
        const deviceId = DeviceId.make("MAC-UDID");
        expect(
          Option.getOrUndefined(yield* service.locateSession({ threadId, deviceId })),
        ).toMatchObject({ threadId, hostId: "mac-mini", deviceId });
        const error = yield* service
          .locateSession({ threadId, deviceId, hostId: LOCAL_DEVICE_HOST_ID })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "DeviceOnOtherHostError",
          host: thisMachine,
          hosts: [macMini],
        });
      }),
    ),
  );
});

describe("Android boot and stream readiness", () => {
  const avd = {
    id: "Medium_Phone_API_37.0",
    name: "Medium_Phone_API_37.0",
    version: "Android",
    platform: "android" as const,
    booted: false,
    physical: false,
  };
  const makeOps = (http: HttpClient.HttpClient, run: DeviceHost.DeviceHostReady["run"]) =>
    makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http,
      run,
      platformAvailable: () => Effect.succeed(true),
    });

  it.effect("waits for sys.boot_completed=1 beyond the hub boot window and warms serve-emu", () =>
    Effect.gen(function* () {
      let bootCompletedPolls = 0;
      let healthCalls = 0;
      let warmed = false;
      const bootStarted = yield* Deferred.make<void>();
      const bootPollReady = yield* Deferred.make<void>();
      const healthStarted = yield* Deferred.make<void>();

      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (url.pathname === "/api/devices/boot") {
              yield* Deferred.succeed(bootStarted, undefined);
              // 178 s boot + 3 s getprop polling crosses 180 s, proving post-boot gets its own budget.
              yield* Effect.sleep(Duration.seconds(178));
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            if (url.pathname === "/vendor/serve-emu/health") {
              expect(url.searchParams.get("device")).toBe("emulator-5554");
              healthCalls++;
              if (healthCalls === 1) {
                yield* Deferred.succeed(healthStarted, undefined);
                // Cold serve-emu init can outlast the client's 15 s first-frame timer.
                yield* Effect.sleep(Duration.seconds(20));
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ok: false, error: "transient scrcpy error" }, { status: 503 }),
                );
              }
              warmed = true;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, status: "streaming" }),
              );
            }
            throw new Error(`Unexpected hub request: ${request.url}`);
          }),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              bootCompletedPolls++;
              if (bootCompletedPolls === 1) yield* Deferred.succeed(bootPollReady, undefined);
              return { code: 0, stdout: bootCompletedPolls >= 3 ? "1\r\n" : "\n", stderr: "" };
            }
            return {
              code: 0,
              stdout: "List of devices attached\nemulator-5554\tdevice\n",
              stderr: "",
            };
          }),
      );

      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(bootStarted);
      yield* TestClock.adjust(Duration.seconds(178));
      yield* Deferred.await(bootPollReady);
      expect(healthCalls).toBe(0);

      yield* TestClock.adjust(Duration.millis(1_500));
      expect(healthCalls).toBe(0);
      yield* TestClock.adjust(Duration.millis(1_500));
      yield* Deferred.await(healthStarted);

      yield* TestClock.adjust(Duration.seconds(20));
      yield* TestClock.adjust(Duration.seconds(2));

      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
      expect(warmed).toBe(true);
    }),
  );

  it.effect("stops a failed boot's emulator only once adb lists it", () =>
    Effect.gen(function* () {
      let registered = false;
      const shutdowns: string[] = [];
      const firstListing = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          // oxlint-disable-next-line eslint/require-yield -- a fake HTTP handler: the generator turns its thrown "Missing shutdown body" into a defect and needs no effect to yield
          Effect.gen(function* () {
            if (new URL(request.url).pathname === "/api/devices/shutdown") {
              if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
              shutdowns.push(new TextDecoder().decode(request.body.body));
              return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                ok: false,
                id: "emulator-5554",
                serial: "emulator-5554",
                error: `Failed while waiting for ${avd.id} to come online`,
              }),
            );
          }),
        ),
        () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(firstListing, undefined);
            return {
              code: 0,
              stdout: `List of devices attached\n${registered ? "emulator-5554\toffline\n" : ""}`,
              stderr: "",
            };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstListing);
      yield* TestClock.adjust(Duration.millis(1_500));
      expect(shutdowns).toEqual([]);

      registered = true;
      yield* TestClock.adjust(Duration.millis(1_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error._tag).toBe("DeviceBootError");
      expect(shutdowns.map((body) => decodeJson(body))).toEqual([
        { platform: "android", id: "emulator-5554" },
      ]);
    }),
  );

  it.effect("fails with launch_failed after a confirmed emulator exit", () =>
    Effect.gen(function* () {
      const firstOmission = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ ok: true, serial: "emulator-5554" }),
            ),
          ),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              return { code: 1, stdout: "", stderr: "adb: device 'emulator-5554' not found" };
            }
            yield* Deferred.succeed(firstOmission, undefined);
            return { code: 0, stdout: "List of devices attached\n", stderr: "" };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstOmission);
      yield* TestClock.adjust(Duration.millis(1_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error).toMatchObject({
        _tag: "DeviceBootError",
        deviceId: avd.id,
        reason: "launch_failed",
      });
    }),
  );
});
