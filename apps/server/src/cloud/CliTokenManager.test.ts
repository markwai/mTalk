import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";

const configuredCloud = ConfigProvider.layer(
  ConfigProvider.fromEnv({
    env: {
      T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_client_test",
      T3CODE_HOSTED_APP_URL: "https://hosted.example.test",
    },
  }),
);

it.effect("refuses expired cloud credentials without contacting OAuth or rotating secrets", () =>
  Effect.gen(function* () {
    const manager = yield* CliTokenManager.CloudCliTokenManager;
    const error = yield* manager.getExisting.pipe(Effect.flip);
    assert.instanceOf(error, CliTokenManager.CloudCliCredentialRefreshError);
    assert.include(String(error.cause), "Cloud OAuth is permanently disabled in mTalk.");
    assert.isFalse(error.requiresLogin);
    assert.isTrue(yield* manager.hasCredential);
  }).pipe(
    Effect.provide(
      CliTokenManager.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(ServerSecretStore.ServerSecretStore)({
              get: () =>
                Effect.succeedSome(
                  new TextEncoder().encode(
                    JSON.stringify({
                      accessToken: "expired",
                      refreshToken: "refresh-token",
                      expiresAtEpochMs: 0,
                    }),
                  ),
                ),
              set: () => Effect.die("disabled OAuth must not rotate credentials"),
            }),
            Layer.mock(ExternalLauncher.ExternalLauncher)({}),
            Layer.succeed(
              HttpClient.HttpClient,
              HttpClient.make(() => Effect.die("disabled OAuth must not send requests")),
            ),
            NodeServices.layer,
            NodeCrypto.layer,
            configuredCloud,
          ),
        ),
      ),
    ),
  ),
);

it.effect("refuses device authorization even with cloud environment variables configured", () =>
  Effect.gen(function* () {
    const error = yield* CliTokenManager.deviceAuthorizationLogin(() =>
      Effect.die("disabled OAuth must not prompt"),
    ).pipe(Effect.flip);
    assert.include(String(error), "Cloud OAuth is permanently disabled in mTalk.");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("disabled OAuth must not send requests")),
        ),
        configuredCloud,
      ),
    ),
  ),
);
