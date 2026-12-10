// @effect-diagnostics nodeBuiltinImport:off - Runs the app's own CLI and reads launchd's plist through native tools.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopHomeOwner from "../backend/DesktopHomeOwner.ts";

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const SERVICE_LABEL = "com.markwai.mtalk.service";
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
    catch: () => new ServiceAttachError({ operation: `running ${file}` }),
  });
});

const installedForHome = Effect.fn("DesktopServiceAttach.installedForHome")(
  function* () {
    const fs = yield* FileSystem.FileSystem;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin" || environment.isDevelopment) return false;
    const plist = environment.path.join(
      environment.homeDirectory,
      "Library",
      "LaunchAgents",
      `${SERVICE_LABEL}.plist`,
    );
    if (!(yield* fs.exists(plist))) return false;
    const { stdout } = yield* command("/usr/libexec/PlistBuddy", [
      "-c",
      "Print :EnvironmentVariables:T3CODE_HOME",
      plist,
    ]);
    const [installed, current] = yield* Effect.all([
      fs.realPath(stdout.trim()),
      fs.realPath(environment.baseDir),
    ]);
    return installed === current;
  },
  Effect.orElseSucceed(() => false),
);

export const tryAttach = Effect.fn("DesktopServiceAttach.tryAttach")(
  function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin" || environment.isDevelopment) return false;
    const installed = yield* installedForHome();
    const owner = yield* DesktopHomeOwner.readLiveHomeOwner();
    const action = DesktopHomeOwner.decideHomeOwner(Option.getOrUndefined(owner), installed);
    if (action !== "attach" && action !== "start-service") return false;
    if (action === "start-service") {
      const uid = yield* HostProcess.UserId;
      if (uid === undefined) return false;
      yield* command("/bin/launchctl", ["kickstart", "-k", `gui/${uid}/${SERVICE_LABEL}`]);
    }
    const httpClient = yield* HttpClient.HttpClient;
    const ready = yield* Effect.gen(function* () {
      while (true) {
        const live = yield* DesktopHomeOwner.readLiveHomeOwner();
        if (Option.isSome(live)) {
          if (!live.value.serviceManaged) return Option.none<URL>();
          const origin =
            live.value.origin === undefined
              ? undefined
              : yield* Effect.try({
                  try: () => new URL(live.value.origin!),
                  catch: () =>
                    new ServiceAttachError({ operation: "reading the recorded service URL" }),
                }).pipe(Effect.orElseSucceed(() => undefined));
          // Credentials minted from this home must never leave the local machine.
          if (
            !origin ||
            origin.protocol !== "http:" ||
            !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname)
          ) {
            return Option.none<URL>();
          }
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
    if (Option.isNone(ready)) {
      yield* Effect.logWarning(
        "mTalk service did not become ready within 35 seconds; falling back to the desktop backend.",
      );
      return false;
    }
    const service = yield* Effect.serviceOption(DesktopServiceAttach);
    if (Option.isNone(service)) return false;
    yield* Ref.set(service.value.origin, ready);
    return true;
  },
  Effect.catch((error) =>
    Effect.logWarning(
      "Could not start or attach to the mTalk service; falling back to the desktop backend.",
      {
        reason: error._tag,
        ...(error._tag === "ServiceAttachError" ? { operation: error.operation } : {}),
      },
    ).pipe(Effect.as(false)),
  ),
);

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
      client: { label, deviceType },
    } = session;
    if (label === "mTalk Desktop" && deviceType === "desktop") {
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
    "mTalk Desktop",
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
          () => new ServiceAttachError({ operation: "replacing the desktop session" }),
        ),
      ),
    });
  }),
);
