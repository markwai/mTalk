// oxlint-disable effecttsgo/global-date -- This pure helper test uses local wall-clock dates.
import { assert, describe, it } from "@effect/vitest";
import {
  OVERLOAD_RETRY_MAX_ATTEMPTS,
  isProviderOverloadFailure,
  nextOverloadRetryAt,
  overloadRetryWindowContains,
  scheduledOverloadRetryAt,
} from "./ProviderOverloadRecovery.ts";

const overnight = { start: "22:00", end: "07:00" } as const;

describe("provider overload recovery", () => {
  it("recognizes exhausted Codex and direct Claude overloads only", () => {
    assert.isTrue(
      isProviderOverloadFailure({
        class: "provider_error",
        code: "serverOverloaded",
        recoveryKind: undefined,
      }),
    );
    assert.isTrue(
      isProviderOverloadFailure({
        class: "provider_error",
        code: "api_error_529",
        recoveryKind: undefined,
      }),
    );
    assert.isFalse(
      isProviderOverloadFailure({
        class: "usage_limit",
        code: "api_error_529",
        recoveryKind: undefined,
      }),
    );
  });

  it("treats an equal start and end as an all-day window", () => {
    assert.isTrue(
      overloadRetryWindowContains(new Date("2026-12-15T13:00:00"), {
        start: "09:00",
        end: "09:00",
      }),
    );
  });

  it("moves retries to the next overnight start when the delay crosses daytime", () => {
    const failedAt = Date.parse("2026-12-15T06:59:00");
    const retryAt = nextOverloadRetryAt(failedAt, 1, overnight);
    const retryDate = new Date(retryAt);
    assert.equal(retryDate.getHours(), 22);
    assert.equal(retryDate.getMinutes(), 0);
    assert.equal(retryDate.getDate(), 15);
  });

  it("keeps deterministic jitter inside the configured window", () => {
    const failedAt = Date.parse("2026-12-15T21:59:59");
    const retryAt = scheduledOverloadRetryAt(failedAt, 1, overnight, 29_999);
    assert.isTrue(overloadRetryWindowContains(new Date(retryAt), overnight));
  });

  it("caps the durable ladder at five attempts", () => {
    assert.equal(OVERLOAD_RETRY_MAX_ATTEMPTS, 5);
    assert.equal(
      nextOverloadRetryAt(Date.parse("2026-12-15T22:00:00"), 99, overnight),
      nextOverloadRetryAt(Date.parse("2026-12-15T22:00:00"), 5, overnight),
    );
  });
});
