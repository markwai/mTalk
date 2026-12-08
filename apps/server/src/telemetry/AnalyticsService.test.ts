import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";

import * as AnalyticsService from "./AnalyticsService.ts";

it.effect("never records or sends analytics, even when explicitly enabled", () =>
  Effect.gen(function* () {
    let requests = 0;
    const client = HttpClient.make(() => {
      requests += 1;
      return Effect.die("Analytics must not send requests");
    });
    yield* Effect.gen(function* () {
      const analytics = yield* AnalyticsService.AnalyticsService;
      assert.isFalse(yield* analytics.record("test.event", { index: 1 }));
      assert.isFalse(yield* analytics.record("test.anonymous", {}, { anonymous: true }));
      yield* analytics.recordOwners([{ source: "device", ownerId: "device-owner" }], "client");
      yield* analytics.flush;
    }).pipe(
      Effect.provide(AnalyticsService.layer),
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3CODE_TELEMETRY_ENABLED: true })),
      ),
    );
    assert.equal(requests, 0);
  }),
);
