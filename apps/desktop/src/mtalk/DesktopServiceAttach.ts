// oxlint-disable effecttsgo/node-builtin-import -- Runs the app's own CLI and reads launchd's plist through native tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { LEGACY_ATTACH_SESSION_LABEL, LEGACY_LAUNCHD_LABEL } from "@t3tools/shared/legacyIdentity";
import { LAUNCHD_LABEL } from "@t3tools/shared/productIdentity";
import { PRODUCT_HOME_ENV_NAMES } from "@t3tools/shared/productHome";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import * as HttpClient from "effect/http/HttpClient";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import { m } from "../i18n/messages.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const SERVICE_LABELS = [LAUNCHD_LABEL, LEGACY_LAUNCHD_LABEL] as const;
export const ATTACH_SESSION_LABEL = "Velo Local Desktop (service attach)";

export const isLocalServiceOrigin = (origin: URL) =>
  origin.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname);

export const isAttachSession = (client: {
  readonly label?: string | undefined;
  readonly deviceType?: string | undefined;
}) =>
  // A session an older build minted still carries the former label.
  (client.label === ATTACH_SESSION_LABEL || client.label === LEGACY_ATTACH_SESSION_LABEL) &&
  client.deviceType === "desktop";

const PairingCredential = Schema.fromJsonString(Schema.Struct({ credential: Schema.String }));
const Sessions = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      sessionId: Schema.String,
      client: Schema.Struct({
        label: Schema.optional(Schema.String),
        deviceType: Schema.optional(Schema.String),
      }),
    }),
  ),
);

const decodeSessions = Schema.decodeEffect(Sessions);
const decodePairingCredential = Schema.decodeEffect(PairingCredential);

class ServiceAttachError extends Schema.TaggedError<ServiceAttachError>()("ServiceAttachError", {
  operation: Schema.String,
  cause: Schema.optional(Schema.Unknown),
}) {}

export class DesktopServiceAttach extends Context.Service<
  DesktopServiceAttach,
  {
    readonly origin: Ref.Ref<Option.Option<URL>>;
    readonly createCredential: Effect.Effect<string, ServiceAttachError>;
  }
>()("@t3tools/desktop/mtalk/DesktopServiceAttach") {}

// Optional only for upstream's isolated IPC/auth harnesses; the application always installs the layer.
export const currentOrigin = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(DesktopServiceAttach);
  return Option.isSome(service) ? yield* Ref.get(service.value.origin) : Option.none<URL>();
});

const command = Effect.fn("DesktopServiceAttach.command")(function* (file: string, args: string[]) {
  return yield* Effect.tryPromise({
    try: () =>
      execFile(file, args, { timeout: 15_000, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } }),
    catch: (cause) =>
      new ServiceAttachError({
        operation: `running ${file}`,
        // execFile's message/stdout/stderr can contain a newly minted credential.
        cause:
          cause instanceof Error
            ? {
                name: cause.name,
                code: "code" in cause ? cause.code : undefined,
                signal: "signal" in cause ? cause.signal : undefined,
              }
            : undefined,
      }),
  });
});

// A service's data folder is the first of these its plist sets, the same order the server reads them.
const plistHome = Effect.fn("DesktopServiceAttach.plistHome")(function* (plist: string) {
  for (const name of PRODUCT_HOME_ENV_NAMES) {
    const printed = yield* command("/usr/libexec/PlistBuddy", [
      "-c",
      `Print :EnvironmentVariables:${name}`,
      plist,
    ]).pipe(Effect.option);
    const home = Option.isSome(printed) ? printed.value.stdout.trim() : "";
    if (home) return Option.some(home);
  }
  return Option.none<string>();
});

// A service set up before the rename keeps the former label until the migration re-registers it.
const installedServiceLabelForHome = Effect.fn("DesktopServiceAttach.installedServiceLabelForHome")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin" || environment.isDevelopment) return Option.none();
    const current = yield* fs.realPath(environment.baseDir);
    for (const label of SERVICE_LABELS) {
      const plist = environment.path.join(
        environment.homeDirectory,
        "Library",
        "LaunchAgents",
        `${label}.plist`,
      );
      if (!(yield* fs.exists(plist))) continue;
      const home = yield* plistHome(plist);
      if (Option.isNone(home)) continue;
      const installed = yield* fs.realPath(home.value).pipe(Effect.option);
      if (Option.getOrUndefined(installed) === current) return Option.some(label);
    }
    return Option.none<string>();
  },
  Effect.orElseSucceed(() => Option.none<string>()),
);

const installedForHome = Effect.fn("DesktopServiceAttach.installedForHome")(function* () {
  return Option.isSome(yield* installedServiceLabelForHome());
});

const attachService = Effect.fn("DesktopServiceAttach.attachService")(
  function* (start: boolean) {
    if (start) {
      // Recheck immediately before kickstart: the service may have acquired the lock meanwhile.
      if (!(yield* DesktopHomeOwner.isHomeOwnershipLocked())) {
        const uid = yield* HostProcess.UserId;
        if (uid === undefined) return false;
        // Kickstart whichever label is installed; registering labels is the migration's job.
        const label = Option.getOrElse(yield* installedServiceLabelForHome(), () => LAUNCHD_LABEL);
        yield* command("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/${label}`]);
      }
    }
    const httpClient = yield* HttpClient.HttpClient;
    const state = yield* DesktopState.DesktopState;
    const ready = yield* Effect.gen(function* () {
      while (true) {
        if (yield* Ref.get(state.quitting)) return Option.none<URL>();
        const live = yield* DesktopHomeOwner.readLiveHomeOwner();
        if (Option.isSome(live)) {
          if (!live.value.serviceManaged) return Option.none<URL>();
          const origin = live.value.origin === undefined ? undefined : URL.parse(live.value.origin);
          // Credentials minted from this home must never leave the local machine.
          if (!origin || !isLocalServiceOrigin(origin)) return Option.none<URL>();
          const response = yield* httpClient
            .get(new URL("/.well-known/oauth-authorization-server", origin))
            .pipe(Effect.timeout("2 seconds"), Effect.option);
          if (Option.isSome(response)) {
            yield* response.value.text.pipe(Effect.ignore);
            if (response.value.status === 200) return Option.some(origin);
          }
        }
        yield* Effect.sleep("250 millis");
      }
    }).pipe(Effect.timeoutOption("35 seconds"), Effect.map(Option.flatten));
    if (Option.isNone(ready)) return false;
    const service = yield* Effect.serviceOption(DesktopServiceAttach);
    if (Option.isNone(service)) return false;
    yield* Ref.set(service.value.origin, ready);
    return true;
  },
  Effect.catch((error) =>
    Effect.logWarning("Could not attach to the Velo service", {
      reason: error._tag,
      ...(error._tag === "ServiceAttachError" ? { operation: error.operation } : {}),
    }).pipe(Effect.as(false)),
  ),
);

export const tryAttach = Effect.fn("DesktopServiceAttach.tryAttach")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "darwin" || environment.isDevelopment) return "skip" as const;
  const state = yield* DesktopState.DesktopState;
  while (true) {
    if (yield* Ref.get(state.quitting)) return "unavailable" as const;
    const installed = yield* installedForHome();
    const owner = yield* DesktopHomeOwner.readLiveHomeOwner();
    const lockHeld = yield* DesktopHomeOwner.isHomeOwnershipLocked();
    const action = DesktopHomeOwner.decideHomeOwner(
      Option.getOrUndefined(owner),
      installed,
      lockHeld,
    );
    if (action === "refuse" && installed) {
      if (!(yield* DesktopHomeOwner.reclaimHomeFromSshServer())) {
        yield* DesktopHomeOwner.awaitHomeOwnershipRelease();
      }
      if (yield* Ref.get(state.quitting)) return "unavailable" as const;
      const remainingOwner = yield* DesktopHomeOwner.readLiveHomeOwner();
      if (Option.isSome(remainingOwner) && !remainingOwner.value.serviceManaged)
        return "owned" as const;
      continue;
    }
    if (!["attach", "start-service", "wait-service"].includes(action)) return "skip" as const;
    yield* (yield* DesktopWindow.DesktopWindow).showConnectingSplash;
    const attached = yield* attachService(action === "start-service");
    if (yield* Ref.get(state.quitting)) return "unavailable" as const;
    if (attached) return "attached" as const;
    const nextAction = DesktopHomeOwner.decideHomeOwner(
      Option.getOrUndefined(yield* DesktopHomeOwner.readLiveHomeOwner()),
      installed,
      yield* DesktopHomeOwner.isHomeOwnershipLocked(),
      true,
    );
    if (nextAction === "refuse") continue;
    if (nextAction === "start-backend") {
      yield* Effect.logWarning(
        "Could not attach to the Velo service; the data folder is free, starting the app backend",
      );
      return "skip" as const;
    }
    const logPath = environment.path.join(environment.stateDir, "logs", "boot-service.log");
    const { response } = yield* (yield* ElectronDialog.ElectronDialog).showMessageBox({
      type: "error",
      title: m(msg("Velo background service is unavailable")),
      message: m(msg("Could not connect to the Velo background service.")),
      detail: m(
        msg`The service may still be starting. If T3CODE_HOST is set in service.env, use a loopback address (127.0.0.1, localhost or ::1), then restart the service. For network sharing, use velo up --lan. Service log: ${{ logPath }}`,
      ),
      buttons: [m(msg("Retry")), m(msg("Quit"))],
      defaultId: 0,
      cancelId: 1,
    });
    if (yield* Ref.get(state.quitting)) return "unavailable" as const;
    if (response !== 0) {
      yield* (yield* ElectronApp.ElectronApp).quit;
      return "unavailable" as const;
    }
  }
});

const mintCredential = Effect.fn("DesktopServiceAttach.createCredential")(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const execPath = yield* HostProcess.ExecutablePath;
  const cli = (args: string[]) =>
    command(execPath, [
      environment.backendEntryPath,
      "auth",
      ...args,
      "--base-dir",
      environment.baseDir,
    ]);
  const sessions = yield* decodeSessions((yield* cli(["session", "list", "--json"])).stdout);
  for (const session of sessions) {
    const {
      // oxlint-disable-next-line t3code/no-rpc-permission-bypass -- CLI session metadata, not an RPC client.
      client,
    } = session;
    if (isAttachSession(client)) {
      yield* cli(["session", "revoke", session.sessionId]);
    }
  }
  const pairing = yield* cli([
    "pairing",
    "create",
    "--json",
    "--ttl",
    "2m",
    "--label",
    ATTACH_SESSION_LABEL,
  ]);
  return (yield* decodePairingCredential(pairing.stdout)).credential;
});

export const createCredential = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(DesktopServiceAttach);
  if (Option.isNone(service))
    return yield* new ServiceAttachError({ operation: "finding the desktop attach service" });
  return yield* service.value.createCredential;
});

export const layer = Layer.effect(
  DesktopServiceAttach,
  Effect.gen(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return DesktopServiceAttach.of({
      origin: yield* Ref.make(Option.none<URL>()),
      createCredential: mintCredential().pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, environment),
        Effect.mapError(
          (cause) =>
            new ServiceAttachError({
              operation: "replacing the desktop session",
              cause: cause._tag === "ServiceAttachError" ? cause : { _tag: cause._tag },
            }),
        ),
      ),
    });
  }),
);
