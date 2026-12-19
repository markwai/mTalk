import { HttpClient, HttpClientRequest } from "effect/http";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

import { AgentFeedbackKind, type AgentFeedbackTrace } from "@t3tools/contracts";
import type { ProviderDimensions } from "../telemetry/ProviderDimensions.ts";

type FeedbackKind = typeof AgentFeedbackKind.Type;

declare const __VELO_BUILD_FEEDBACK_INBOX_URL__: string | undefined;
declare const __VELO_BUILD_FEEDBACK_INBOX_TOKEN__: string | undefined;

const buildValue = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

export interface FeedbackDeliveryReport {
  readonly id: string;
  readonly kind: FeedbackKind;
  readonly subject: string;
  readonly expected: string;
  readonly actual: string;
  readonly workaround: string;
  readonly userRequested: boolean;
  readonly source: "mcp" | "cli";
  readonly trace: AgentFeedbackTrace | null;
}

export interface FeedbackDeliveryResult {
  /** False when this build has no configured inbox and must remain local-only. */
  readonly configured: boolean;
  readonly sent: boolean;
  readonly reason: "not_configured" | "unavailable" | "sent";
}

export class FeedbackDeliveryService extends Context.Service<
  FeedbackDeliveryService,
  {
    readonly configured: boolean;
    readonly deliver: (
      report: FeedbackDeliveryReport,
      dimensions: Partial<ProviderDimensions>,
      errorCode?: string,
    ) => Effect.Effect<FeedbackDeliveryResult>;
  }
>()("t3/feedback/FeedbackDeliveryService") {}

const isValidInboxUrl = (url: string) => {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" &&
        (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1"))
    );
  } catch {
    return false;
  }
};

const configuredUrl = buildValue(
  typeof __VELO_BUILD_FEEDBACK_INBOX_URL__ === "undefined" ? "" : __VELO_BUILD_FEEDBACK_INBOX_URL__,
);
const configuredToken = buildValue(
  typeof __VELO_BUILD_FEEDBACK_INBOX_TOKEN__ === "undefined"
    ? ""
    : __VELO_BUILD_FEEDBACK_INBOX_TOKEN__,
);

export const feedbackDeliveryConfigured = (() => {
  try {
    const parsed = new URL(configuredUrl);
    return (
      configuredToken !== "" &&
      (parsed.protocol === "https:" ||
        (parsed.protocol === "http:" &&
          (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")))
    );
  } catch {
    return false;
  }
})();

const make = Effect.fn("FeedbackDeliveryService.make")(function* (url: string, token: string) {
  const http = yield* HttpClient.HttpClient;
  const configured = isValidInboxUrl(url) && token !== "";

  const deliver = Effect.fn("FeedbackDeliveryService.deliver")(function* (
    report: FeedbackDeliveryReport,
    dimensions: Partial<ProviderDimensions>,
    errorCode?: string,
  ) {
    if (!configured) return { configured: false, sent: false, reason: "not_configured" } as const;

    // The report id is carried as an idempotency key. It is the only identifier sent by Velo.
    const payload = {
      reportId: report.id,
      kind: report.kind,
      subject: report.subject,
      userRequested: report.userRequested,
      source: report.source,
      ...(dimensions.provider === undefined ? {} : { provider: dimensions.provider }),
      ...(dimensions.model === undefined ? {} : { model: dimensions.model }),
      ...(errorCode === undefined ? {} : { errorCode }),
      ...(report.userRequested
        ? {
            expected: report.expected,
            actual: report.actual,
            workaround: report.workaround,
            ...(report.trace === null ? {} : { trace: report.trace }),
          }
        : {}),
    };
    const request = HttpClientRequest.post(`${url.replace(/\/$/u, "")}/v1/reports`).pipe(
      HttpClientRequest.setHeaders({
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "Idempotency-Key": report.id,
      }),
      HttpClientRequest.bodyJsonUnsafe(payload),
    );
    const sent = yield* http.execute(request).pipe(
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.map((response) => response.status >= 200 && response.status < 300),
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => false),
    );
    return { configured: true, sent, reason: sent ? ("sent" as const) : ("unavailable" as const) };
  });

  return FeedbackDeliveryService.of({ configured, deliver });
});

export const layerWithConfig = (url: string, token: string) =>
  Layer.effect(FeedbackDeliveryService, make(url.trim(), token.trim())).pipe(
    Layer.provide(FetchHttpClient.layer),
  );

export const layer = layerWithConfig(configuredUrl, configuredToken);
