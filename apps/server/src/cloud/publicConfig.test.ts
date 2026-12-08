import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { makeCloudCliOAuthConfig, makeRelayUrlConfig } from "./publicConfig.ts";

it.effect("keeps relay and cloud OAuth disabled even with runtime or embedded config", () =>
  Effect.gen(function* () {
    const oauth = yield* Effect.flip(
      makeCloudCliOAuthConfig({
        clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
        clerkCliOAuthClientIdFallback: "oauth_client_embedded",
      }),
    );
    const relay = yield* Effect.flip(makeRelayUrlConfig("https://relay.example.test"));
    assert.include(oauth.message, "Cloud OAuth is permanently disabled in mTalk.");
    assert.include(relay.message, "Cloud relay is permanently disabled in mTalk.");
  }).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://runtime.example.test" } }),
      ),
    ),
  ),
);
