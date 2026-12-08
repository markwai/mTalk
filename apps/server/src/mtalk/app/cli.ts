import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  MtalkConfigError,
  MtalkConfigScope,
} from "@t3tools/contracts";
import { configJson } from "./json.ts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, GlobalFlag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { baseDirFlag, resolveCliAuthConfig } from "../../cli/config.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";

const decodeScope = Schema.decodeUnknownSync(MtalkConfigScope);
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const scopePath = (path = "serverSettings") => {
  const [scope, ...rest] = path.split(".");
  return {
    scope: decodeScope(scope),
    ...(rest.length ? { path: rest.join(".") } : {}),
  };
};
const commandError = (cause: unknown) =>
  new MtalkConfigError({
    code: "unavailable",
    message: "Config command failed. Start this mTalk server and check the command arguments.",
    cause,
  });
const call = Effect.fn("cli.mtalk.settings")(function* (
  baseDir: Option.Option<string>,
  operation: string,
  payload: unknown,
) {
  const config = yield* resolveCliAuthConfig({ baseDir }, yield* GlobalFlag.LogLevel, {
    quietLogs: true,
  });
  return yield* Effect.gen(function* () {
    const state = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
      Effect.mapError(commandError),
    );
    if (Option.isNone(state))
      return yield* new MtalkConfigError({
        code: "unavailable",
        message: "Start this mTalk server before using settings or docs commands.",
      });
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* Effect.acquireRelease(
      auth.issueSession({
        subject: "cli",
        label: "mtalk settings",
        scopes: [
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthOrchestrationOperateScope,
          AuthOrchestrationReadScope,
          AuthAccessWriteScope,
        ],
        ttl: Duration.minutes(2),
      }),
      (issued) => auth.revokeSession(issued.sessionId).pipe(Effect.ignore),
    );
    const client = yield* HttpClient.HttpClient;
    const req = yield* HttpClientRequest.bodyJson(
      HttpClientRequest.post(new URL("/api/mtalk/app/command", state.value.origin).href),
      { operation, payload },
    );
    const res = yield* client.execute(HttpClientRequest.bearerToken(req, session.token));
    const json = yield* res.json;
    if (res.status !== 200)
      return yield* new MtalkConfigError({
        code: "invalid",
        message:
          typeof json === "object" && json !== null && "message" in json
            ? String(json.message)
            : "Config command was refused by the server.",
      });
    yield* Console.log(yield* configJson(json));
  }).pipe(
    Effect.scoped,
    Effect.provide(EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config)))),
    Effect.provide(FetchHttpClient.layer),
  );
});
const optionalPath = Argument.String("path").pipe(Argument.optional);
const get = Command.make("get", { baseDir: baseDirFlag, path: optionalPath }).pipe(
  Command.withHandler((f) =>
    Effect.try({ try: () => scopePath(Option.getOrUndefined(f.path)), catch: commandError }).pipe(
      Effect.flatMap((p) => call(f.baseDir, "read", p)),
    ),
  ),
);
const schema = Command.make("schema", {
  baseDir: baseDirFlag,
  scope: Argument.String("scope").pipe(Argument.optional),
}).pipe(
  Command.withHandler((f) =>
    call(f.baseDir, "schema", Option.isSome(f.scope) ? { scope: f.scope.value } : {}),
  ),
);
const set = Command.make("set", {
  baseDir: baseDirFlag,
  path: Argument.String("path"),
  json: Argument.String("json"),
}).pipe(
  Command.withHandler((f) =>
    Effect.gen(function* () {
      const value = yield* decodeJson(f.json);
      const target = yield* Effect.try({ try: () => scopePath(f.path), catch: commandError });
      return yield* call(f.baseDir, "update", { ...target, value });
    }),
  ),
);
const validate = Command.make("validate", { baseDir: baseDirFlag }).pipe(
  Command.withHandler((f) => call(f.baseDir, "validate", {})),
);
const changes = Command.make("changes", { baseDir: baseDirFlag }).pipe(
  Command.withHandler((f) => call(f.baseDir, "changes", {})),
);
const revert = Command.make("revert", { baseDir: baseDirFlag, id: Argument.String("id") }).pipe(
  Command.withHandler((f) => call(f.baseDir, "revert", { changeId: f.id })),
);
const confirm = Command.make("confirm", {
  baseDir: baseDirFlag,
  pendingId: Argument.String("pending-id"),
  token: Argument.String("token"),
}).pipe(
  Command.withHandler((f) =>
    call(f.baseDir, "confirm", { pendingId: f.pendingId, confirmationToken: f.token }),
  ),
);
export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("Read, validate and change mTalk config, with approval and undo."),
  Command.withSubcommands([get, schema, set, validate, changes, revert, confirm]),
);
export const docsCommand = Command.make("docs", {
  baseDir: baseDirFlag,
  query: Argument.String("query").pipe(Argument.optional),
}).pipe(
  Command.withDescription("Search this running mTalk version's bundled guides."),
  Command.withHandler((f) =>
    call(f.baseDir, "docsSearch", { query: Option.getOrUndefined(f.query) }),
  ),
);
