import type { ServerSettings, UsageLimitSourceId } from "@t3tools/contracts";
import {
  introducesDuplicateUsageHub,
  validUsageAddress,
} from "@t3tools/shared/mtalk/usage/sources";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import { SECRET_REDACTED } from "../../settingsSecrets.ts";
import { makeUsageKeyReader } from "./keyFile.ts";

// Check the decoded result before consuming a secretRef and again under the settings write lock.
export const makeUsageValidator = Effect.gen(function* () {
  const readKey = yield* makeUsageKeyReader;
  return Effect.fn("Usage.validateSources")(function* <E>(
    current: ServerSettings,
    next: ServerSettings,
    materialized: Effect.Effect<ServerSettings, E>,
    canReadFiles = true,
  ) {
    if (introducesDuplicateUsageHub(current.usageLimitSources, next.usageLimitSources)) {
      return { operation: "normalize", message: "This hub is already configured." } as const;
    }
    let resolved: ServerSettings | undefined;
    for (const [key, source] of Object.entries(next.usageLimitSources)) {
      const id = key as UsageLimitSourceId;
      const old = current.usageLimitSources[id];
      if (Equal.equals(old, source)) continue;
      if (source.managementKeyFile) {
        const sameFile = old?.managementKeyFile === source.managementKeyFile;
        if (
          !canReadFiles ||
          source.managementKey ||
          (sameFile && old.url !== source.url) ||
          !validUsageAddress(source.url, true) ||
          (source.enabled &&
            (!sameFile || !old.enabled) &&
            !(yield* readKey(source.managementKeyFile)))
        ) {
          return {
            operation: "read-secret",
            message:
              "Use a private, readable key file and a secure address. Re-select the file when moving a source.",
          } as const;
        }
        continue;
      }
      const credential = source.managementKey;
      // A redirected stored secret is removed by the settings layer, leaving an uncredentialed entry.
      if (!credential && old?.managementKey && old.url !== source.url) {
        const redirected = URL.parse(source.url);
        if (
          redirected &&
          !redirected.username &&
          !redirected.password &&
          /^https?:$/.test(redirected.protocol)
        )
          continue;
      }
      if (validUsageAddress(source.url, !!credential)) continue;
      // Permit metadata edits and redacted echoes for existing LAN credentials.
      if (old?.url === source.url && old.kind === source.kind) {
        if (!credential || Equal.equals(old.managementKey, credential)) continue;
        if (old.managementKey === SECRET_REDACTED && typeof credential === "string") {
          resolved ??= yield* materialized;
          if (resolved.usageLimitSources[id]?.managementKey === credential) continue;
        }
      }
      return {
        operation: "read-secret",
        message:
          "Use a plain HTTP or HTTPS address without embedded credentials, query or fragment. Remote keys require HTTPS.",
      } as const;
    }
    return undefined;
  });
});
