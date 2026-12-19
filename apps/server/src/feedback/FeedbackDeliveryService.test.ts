import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as Delivery from "./FeedbackDeliveryService.ts";

const report = {
  id: "report:one",
  kind: "bug" as const,
  subject: "t3_feedback",
  expected: "a result",
  actual: "an error",
  workaround: "retried",
  userRequested: true,
  source: "mcp" as const,
  trace: {
    turns: 1,
    textTurns: 0,
    truncated: false,
    entries: [],
  },
};

it.effect("posts the scrubbed payload with an idempotency key", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer inbox-token");
      expect(new Headers(init?.headers).get("idempotency-key")).toBe(report.id);
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        reportId: report.id,
        kind: "bug",
        subject: "t3_feedback",
        userRequested: true,
        source: "mcp",
        provider: "codex",
        model: "gpt-5.5",
        errorCode: "tool_failed",
        expected: report.expected,
        actual: report.actual,
        workaround: report.workaround,
        trace: report.trace,
      });
      return new Response(null, { status: 202 });
    });
    const service = yield* Delivery.FeedbackDeliveryService.pipe(
      Effect.provide(Delivery.layerWithConfig("https://inbox.test", "inbox-token")),
    );
    const result = yield* service
      .deliver(report, { provider: "codex", model: "gpt-5.5" }, "tool_failed")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(result).toEqual({ configured: true, sent: true, reason: "sent" });
    expect(upstream).toHaveBeenCalledTimes(1);
  }),
);

it.effect("keeps automatic reports metadata-only and treats non-2xx as a failed delivery", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toEqual({
        reportId: report.id,
        kind: "bug",
        subject: "t3_feedback",
        userRequested: false,
        source: "mcp",
        provider: "codex",
        model: "gpt-5.5",
        errorCode: "tool_failed",
      });
      return new Response(null, { status: 503 });
    });
    const service = yield* Delivery.FeedbackDeliveryService.pipe(
      Effect.provide(Delivery.layerWithConfig("https://inbox.test", "inbox-token")),
    );
    const result = yield* service
      .deliver(
        { ...report, userRequested: false, trace: null },
        { provider: "codex", model: "gpt-5.5" },
        "tool_failed",
      )
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(result).toEqual({ configured: true, sent: false, reason: "unavailable" });
  }),
);

it.effect("does not call HTTP when the build has no inbox configuration", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const service = yield* Delivery.FeedbackDeliveryService.pipe(
      Effect.provide(Delivery.layerWithConfig("", "")),
    );
    const result = yield* service
      .deliver(report, {})
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(result).toEqual({ configured: false, sent: false, reason: "not_configured" });
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("requires HTTPS except for localhost test inboxes", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const remoteHttp = yield* Delivery.FeedbackDeliveryService.pipe(
      Effect.provide(Delivery.layerWithConfig("http://inbox.test", "inbox-token")),
    );
    const localhost = yield* Delivery.FeedbackDeliveryService.pipe(
      Effect.provide(Delivery.layerWithConfig("http://127.0.0.1:8080", "inbox-token")),
    );
    expect(remoteHttp.configured).toBe(false);
    expect(localhost.configured).toBe(true);
    expect(
      yield* remoteHttp
        .deliver(report, {})
        .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    ).toEqual({ configured: false, sent: false, reason: "not_configured" });
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("treats an inbox timeout as a failed delivery", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(() => new Promise(() => {}));
    const service = yield* Delivery.FeedbackDeliveryService.pipe(
      Effect.provide(Delivery.layerWithConfig("https://inbox.test", "inbox-token")),
    );
    const fiber = yield* Effect.forkChild(
      service.deliver(report, {}).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    yield* TestClock.adjust("10 seconds");
    expect(yield* Fiber.join(fiber)).toEqual({
      configured: true,
      sent: false,
      reason: "unavailable",
    });
  }),
);
