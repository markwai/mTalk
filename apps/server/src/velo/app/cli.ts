import {
  AuthAccessWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  VELO_APP_COMMAND_ROUTE,
  VeloConfigError,
  VeloConfigScope,
} from "@t3tools/contracts";
import { legacyApiRoute } from "@t3tools/shared/legacyIdentity";
import { configJson } from "./json.ts";
import { parseSubpathSegments, replaceSegments } from "./safety.ts";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../../config.ts";
import { baseDirFlag, resolveCliAuthConfig } from "../../cli/config.ts";
import { expandHomePath } from "../../os-jank.ts";
import { readLiveServerRuntimeState } from "../../serverRuntimeState.ts";

const decodeScope = Schema.decodeUnknownSync(VeloConfigScope);
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));
const isVeloConfigError = Schema.is(VeloConfigError);
const scopePath = (path = "serverSettings") => {
  const [scope, ...rest] = path.split(".");
  return {
    scope: decodeScope(scope),
    ...(rest.length ? { path: rest.join(".") } : {}),
  };
};
const commandError = (cause: unknown) =>
  new VeloConfigError({
    code: "unavailable",
    message: "Config command failed. Start this Velo server and check the command arguments.",
    cause,
  });

export function parseSecretFileSpec(spec: string): {
  readonly subpath: string;
  readonly filePath: string;
} {
  const eq = spec.indexOf("=");
  if (eq === -1) return { subpath: "", filePath: spec };
  const left = spec.slice(0, eq);
  const right = spec.slice(eq + 1);
  if (left === ".") return { subpath: "", filePath: right };
  if (
    left.length > 0 &&
    !left.startsWith("/") &&
    !left.startsWith("~") &&
    !left.startsWith("./") &&
    !left.startsWith("../")
  ) {
    return { subpath: left, filePath: right };
  }
  return { subpath: "", filePath: spec };
}

export function injectSecretValue(
  current: { readonly hasValue: boolean; readonly value: unknown },
  subpath: string,
  secret: string,
  targetPath = "",
  scope?: VeloConfigScope,
): { readonly hasValue: boolean; readonly value: unknown } {
  const normalizedSubpath = subpath === "." ? "" : subpath;
  if (normalizedSubpath === "") {
    if (current.hasValue) {
      throw new VeloConfigError({
        code: "invalid",
        message:
          "Use <subpath>=<file> or --secret-stdin <subpath> when combining with a JSON value, or omit JSON to set the secret directly.",
      });
    }
    return { hasValue: true, value: secret };
  }
  const keySegments = parseSubpathSegments(normalizedSubpath, targetPath, scope);
  if (current.hasValue && (current.value === null || typeof current.value !== "object")) {
    throw new VeloConfigError({
      code: "invalid",
      message: `Cannot inject secret at "${normalizedSubpath}" into a non-object JSON value.`,
    });
  }
  return {
    hasValue: true,
    value: replaceSegments(current.hasValue ? current.value : {}, keySegments, secret),
  };
}

const stripTrailingNewlines = (raw: string) => raw.replace(/[\r\n]+$/, "");

const readStdinText = () =>
  Stdio.Stdio.pipe(
    Effect.flatMap((stdio) => stdio.stdin.pipe(Stream.decodeText(), Stream.mkString)),
    Effect.mapError(
      (cause) =>
        new VeloConfigError({
          code: "invalid",
          message: "Could not read standard input.",
          cause,
        }),
    ),
  );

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
      return yield* new VeloConfigError({
        code: "unavailable",
        message: "Start this Velo server before using settings or docs commands.",
      });
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const session = yield* Effect.acquireRelease(
      auth.issueSession({
        subject: "cli",
        label: "velo settings",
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
    const sendCommand = (route: string) =>
      HttpClientRequest.bodyJson(HttpClientRequest.post(new URL(route, state.value.origin).href), {
        operation,
        payload,
      }).pipe(
        Effect.flatMap((req) => client.execute(HttpClientRequest.bearerToken(req, session.token))),
      );
    let res = yield* sendCommand(VELO_APP_COMMAND_ROUTE);
    if (res.status === 404) {
      res = yield* sendCommand(legacyApiRoute(VELO_APP_COMMAND_ROUTE));
    }
    const json = yield* res.json;
    if (res.status !== 200) {
      const errorCode =
        typeof json === "object" && json !== null && "error" in json ? String(json.error) : "";
      if (operation === "updateWithSecrets" && errorCode === "invalid_command") {
        return yield* new VeloConfigError({
          code: "unavailable",
          message:
            "The running Velo server is an older version that does not support CLI secret injection. Restart or update Velo and retry.",
        });
      }
      return yield* new VeloConfigError({
        code: "invalid",
        message:
          typeof json === "object" && json !== null && "message" in json
            ? String(json.message)
            : "Config command was refused by the server.",
      });
    }
    yield* Console.log(yield* configJson(json));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config))),
        FetchHttpClient.layer,
      ),
    ),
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
  path: Argument.String("scope.path").pipe(Argument.optional),
}).pipe(
  Command.withHandler((f) =>
    Option.match(f.path, {
      onNone: () => call(f.baseDir, "schema", {}),
      onSome: (raw) =>
        Effect.try({ try: () => scopePath(raw), catch: commandError }).pipe(
          Effect.flatMap((p) => call(f.baseDir, "schema", p)),
        ),
    }),
  ),
);
const set = Command.make("set", {
  baseDir: baseDirFlag,
  secretFile: Flag.String("secret-file").pipe(
    Flag.withDescription(
      "Read a secret from a file (keeps it out of argv). Use <subpath>=<file> to inject into a JSON object, or <file> alone when setting a secret field directly.",
    ),
    Flag.atLeast(0),
  ),
  secretStdin: Flag.String("secret-stdin").pipe(
    Flag.withDescription(
      "Read a secret from stdin and inject it at <subpath> (or '.' to set the path directly).",
    ),
    Flag.optional,
  ),
  validateOnly: Flag.Boolean("validate-only").pipe(
    Flag.withDescription("Validate the change and print the diff without applying it."),
    Flag.withDefault(false),
  ),
  path: Argument.String("path"),
  json: Argument.String("json").pipe(Argument.optional),
}).pipe(
  Command.withHandler((f) =>
    Effect.gen(function* () {
      const rawJsonArg = Option.getOrUndefined(f.json);
      if (rawJsonArg === "-" && Option.isSome(f.secretStdin)) {
        return yield* new VeloConfigError({
          code: "invalid",
          message: "Cannot read both JSON ('-') and --secret-stdin from standard input.",
        });
      }
      let state: { readonly hasValue: boolean; readonly value: unknown } = {
        hasValue: false,
        value: undefined,
      };
      if (rawJsonArg !== undefined) {
        const jsonText = rawJsonArg === "-" ? yield* readStdinText() : rawJsonArg;
        state = { hasValue: true, value: yield* decodeJson(jsonText) };
      }
      const target = yield* Effect.try({ try: () => scopePath(f.path), catch: commandError });
      const targetPath = target.path ?? "";
      const fs = yield* FileSystem.FileSystem;
      const secretPaths: string[] = [];
      for (const spec of f.secretFile) {
        const { subpath, filePath } = parseSecretFileSpec(spec);
        if (!filePath.trim()) {
          return yield* new VeloConfigError({
            code: "invalid",
            message: `Missing file path in --secret-file "${spec}".`,
          });
        }
        const resolved = yield* expandHomePath(filePath);
        const secret = stripTrailingNewlines(
          yield* fs.readFileString(resolved).pipe(
            Effect.mapError(
              (cause) =>
                new VeloConfigError({
                  code: "invalid",
                  message: `Could not read secret file "${filePath}".`,
                  cause,
                }),
            ),
          ),
        );
        state = yield* Effect.try({
          try: () => injectSecretValue(state, subpath, secret, targetPath, target.scope),
          catch: (error) => (isVeloConfigError(error) ? error : commandError(error)),
        });
        secretPaths.push(subpath === "." ? "" : subpath);
      }
      if (Option.isSome(f.secretStdin)) {
        const secretSubpath = f.secretStdin.value;
        const secret = stripTrailingNewlines(yield* readStdinText());
        state = yield* Effect.try({
          try: () => injectSecretValue(state, secretSubpath, secret, targetPath, target.scope),
          catch: (error) => (isVeloConfigError(error) ? error : commandError(error)),
        });
        secretPaths.push(secretSubpath === "." ? "" : secretSubpath);
      }
      if (!state.hasValue) {
        return yield* new VeloConfigError({
          code: "invalid",
          message: "Provide a JSON value (or '-' for stdin), --secret-file, or --secret-stdin.",
        });
      }
      const operation = secretPaths.length > 0 ? "updateWithSecrets" : "update";
      return yield* call(f.baseDir, operation, {
        ...target,
        value: state.value,
        ...(f.validateOnly ? { validateOnly: true } : {}),
        ...(secretPaths.length > 0 ? { secretPaths } : {}),
      });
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
export const settingsCommand = Command.make("settings").pipe(
  Command.withDescription("Read, validate and change Velo config, with undo."),
  Command.withSubcommands([get, schema, set, validate, changes, revert]),
);
export const docsCommand = Command.make("docs", {
  baseDir: baseDirFlag,
  query: Argument.String("query").pipe(Argument.optional),
}).pipe(
  Command.withDescription("Search this running Velo version's bundled guides."),
  Command.withHandler((f) =>
    call(f.baseDir, "docsSearch", { query: Option.getOrUndefined(f.query) }),
  ),
);
