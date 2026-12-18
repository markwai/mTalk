import {
  AuthAccessWriteScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  VELO_APP_COMMAND_ROUTE,
  VeloConfigReadInput,
  VeloConfigSchemaInput,
  VeloConfigUpdateInput,
  VeloConfigConfirmInput,
  VeloConfigRevertInput,
  VeloDocsSearchInput,
  VeloConfigError,
} from "@t3tools/contracts";
import { legacyApiRoute } from "@t3tools/shared/legacyIdentity";
import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as EnvironmentAuth from "../../auth/EnvironmentAuth.ts";
import { VeloConfigService } from "./VeloConfigService.ts";

const CliUpdateWithSecretsInput = Schema.Struct({
  ...VeloConfigUpdateInput.fields,
  secretPaths: Schema.Array(Schema.String).check(Schema.isMinLength(1)),
});
const Request = Schema.Struct({
  operation: Schema.Literals([
    "read",
    "schema",
    "update",
    "updateWithSecrets",
    "confirm",
    "changes",
    "revert",
    "docsSearch",
    "validate",
  ]),
  payload: Schema.Unknown,
});
const decode = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  input: unknown,
) =>
  Schema.decodeUnknownEffect(schema)(input).pipe(
    Effect.mapError(
      (cause) =>
        new VeloConfigError({
          code: "invalid",
          message: "Invalid config command. See velo settings --help.",
          cause,
        }),
    ),
  );
const makeRoute = (
  service: VeloConfigService["Service"],
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
) => {
  const handler = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const response = (value: unknown, status = 200) =>
      HttpServerResponse.jsonUnsafe(value, { status, headers: { "cache-control": "no-store" } });
    if (request.headers.origin !== undefined) return response({ error: "origin_not_allowed" }, 403);
    const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
    if (session._tag === "None") return response({ error: "unauthorized" }, 401);
    // This owner CLI route accepts environment sessions only; MCP and peer clients use the tools.
    if (session.value.subject !== "cli") return response({ error: "owner_cli_required" }, 403);
    const body = yield* request.json.pipe(
      Effect.flatMap((input) => decode(Request, input)),
      Effect.option,
    );
    if (body._tag === "None") return response({ error: "invalid_command" }, 400);
    const { operation, payload } = body.value;
    const writes = ["update", "updateWithSecrets", "confirm", "revert", "validate"].includes(
      operation,
    );
    const required = writes
      ? [
          AuthSettingsWriteScope,
          AuthProvidersManageScope,
          AuthOrchestrationOperateScope,
          AuthAccessWriteScope,
        ]
      : [AuthOrchestrationReadScope];
    if (required.some((scope) => !session.value.scopes.includes(scope)))
      return response({ error: "scope_required" }, 403);
    const caller = {
      actor: `cli:${session.value.sessionId}`,
      human: true,
      canReadFiles: session.value.scopes.includes(AuthFilesystemReadScope),
      live: true,
      runtimeMode: "full-access",
    };
    return yield* Effect.gen(function* () {
      switch (operation) {
        case "read":
          return yield* service.read(yield* decode(VeloConfigReadInput, payload));
        case "schema": {
          const parsed = yield* decode(VeloConfigSchemaInput, payload);
          return yield* service.schema(parsed.scope, parsed.path);
        }
        case "update": {
          return yield* service.update(yield* decode(VeloConfigUpdateInput, payload), caller);
        }
        case "updateWithSecrets": {
          const parsed = yield* decode(CliUpdateWithSecretsInput, payload);
          const { secretPaths, ...input } = parsed;
          return yield* service.update(input, { ...caller, secretPaths });
        }
        case "confirm":
          return yield* service.confirm(yield* decode(VeloConfigConfirmInput, payload), caller);
        case "changes":
          return yield* service.changes({ includeTokens: false });
        case "revert":
          return yield* service.revert(
            (yield* decode(VeloConfigRevertInput, payload)).changeId,
            caller,
          );
        case "docsSearch":
          return yield* service.docsSearch((yield* decode(VeloDocsSearchInput, payload)).query);
        case "validate": {
          yield* service.validate();
          return { valid: true };
        }
      }
    }).pipe(
      Effect.map((value) => response(value)),
      Effect.catch((error) =>
        Effect.succeed(
          response(
            { error: error.code, message: error.message },
            error.code === "forbidden" ? 403 : 400,
          ),
        ),
      ),
    );
  });
  return Layer.mergeAll(
    HttpRouter.add("POST", VELO_APP_COMMAND_ROUTE, handler),
    HttpRouter.add("POST", legacyApiRoute(VELO_APP_COMMAND_ROUTE), handler),
  );
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    return makeRoute(yield* VeloConfigService, yield* EnvironmentAuth.EnvironmentAuth);
  }),
);
