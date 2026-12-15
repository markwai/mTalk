// @effect-diagnostics-next-line nodeBuiltinImport:off -- Authenticated encryption protects local config history. The key lives only in the host secret store.
import * as NodeCrypto from "node:crypto";
import {
  MtalkConfigError,
  ProjectId,
  SecretRef,
  UsageLimitSourceConfig,
  UsageLimitSourceId,
  type MtalkConfigDiff,
  type MtalkConfigUpdateInput,
} from "@t3tools/contracts";
import {
  introducesDuplicateUsageHub,
  sameSource,
  validUsageAddress,
} from "@t3tools/shared/mtalk/usage/sources";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Settings from "../../serverSettings.ts";
import { SECRET_REDACTED } from "../../settingsSecrets.ts";
import { makeUsageKeyReader } from "../usage/keyFile.ts";
import type { ConfigCaller } from "./MtalkConfigService.ts";
import { record } from "./safety.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const parse = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const invalid = () =>
  new MtalkConfigError({
    code: "invalid",
    message:
      "Choose one usage source. Check the label, address and key. Use HTTPS or loopback for credentials.",
  });
const unavailable = () =>
  new MtalkConfigError({
    code: "secret",
    message:
      "Cannot read this credential. Use a new secret request in the same project or an owner-only (0600) file on this Mac.",
  });
const conflict = () =>
  new MtalkConfigError({
    code: "conflict",
    message: "The usage source or its key changed. Request a fresh preview.",
  });
const plain = () =>
  new MtalkConfigError({
    code: "secret",
    message:
      "Use request_secret and pass {secretRef} for the management key. Never paste credentials.",
  });
const decode = Schema.decodeUnknownOption(UsageLimitSourceConfig, { onExcessProperty: "error" });
const refPattern = /^secret-ref:[0-9a-f]{32}$/;
const requested = Schema.Struct({ secretRef: SecretRef, projectId: ProjectId });
const isRequest = Schema.is(requested);
const prefix = "usageLimitSources.";
export const isUsageChange = (input: { readonly scope: string; readonly path?: string }) =>
  input.scope === "serverSettings" &&
  (input.path === "usageLimitSources" || input.path?.startsWith(prefix) === true);

export const makeUsageConfig = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const settings = yield* Settings.ServerSettingsService;
  const readKey = yield* makeUsageKeyReader;
  const key = store.getOrCreateRandom("usage-config-history", 32).pipe(
    Effect.mapError(unavailable),
    Effect.filterOrFail((k) => k.length === 32, unavailable),
  );
  // The journal keeps a reversible snapshot for 30 days. Bind it to the exact source and destination.
  const protect = Effect.fn("UsageConfig.protect")(function* (
    id: UsageLimitSourceId,
    source: UsageLimitSourceConfig | undefined,
    request?: typeof requested.Type,
  ) {
    if (!source) return null;
    if (!request && source.managementKey === "") return source;
    const iv = NodeCrypto.randomBytes(12);
    const cipher = NodeCrypto.createCipheriv("aes-256-gcm", yield* key, iv);
    cipher.setAAD(
      Buffer.from(yield* encode([id, source.kind, source.url]).pipe(Effect.mapError(unavailable))),
    );
    const data = Buffer.concat([
      cipher.update(
        yield* encode(request ?? source.managementKey).pipe(Effect.mapError(unavailable)),
      ),
      cipher.final(),
    ]);
    return {
      ...source,
      managementKey: {
        sealed: Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64"),
        ...(request ? { fromRequest: true } : {}),
      },
    };
  });
  const restore = Effect.fn("UsageConfig.restore")(function* (
    id: UsageLimitSourceId,
    value: unknown,
    caller?: ConfigCaller,
  ) {
    if (value === null) return undefined;
    const raw = record(value);
    let managementKey: unknown = raw.managementKey;
    if (managementKey !== "") {
      const sealed = record(managementKey).sealed;
      if (typeof sealed !== "string") return yield* unavailable();
      const secretKey = yield* key;
      const context = yield* encode([id, raw.kind, raw.url]).pipe(Effect.mapError(unavailable));
      const text = yield* Effect.try({
        try: () => {
          const bytes = Buffer.from(sealed, "base64");
          const cipher = NodeCrypto.createDecipheriv(
            "aes-256-gcm",
            secretKey,
            bytes.subarray(0, 12),
          );
          cipher.setAAD(Buffer.from(context));
          cipher.setAuthTag(bytes.subarray(12, 28));
          return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]).toString(
            "utf8",
          );
        },
        catch: unavailable,
      });
      managementKey = yield* parse(text).pipe(Effect.mapError(unavailable));
      if (isRequest(managementKey)) {
        if (!caller?.requests || (caller.projectId && caller.projectId !== managementKey.projectId))
          return yield* unavailable();
        const value = yield* caller.requests
          .consume({ ref: managementKey.secretRef, projectId: managementKey.projectId })
          .pipe(Effect.mapError(unavailable));
        if (!value || value === SECRET_REDACTED || !/^[!-~]{1,8192}$/.test(value))
          return yield* unavailable();
        managementKey = value;
      }
    }
    const result = decode({ ...raw, managementKey });
    if (Option.isNone(result)) return yield* invalid();
    return result.value;
  });
  const get = Effect.fn("UsageConfig.get")(function* (id: UsageLimitSourceId) {
    const { usageLimitSources: sources } = yield* settings.getSettings.pipe(
      Effect.mapError(unavailable),
    );
    return { sources, source: Object.hasOwn(sources, id) ? sources[id] : undefined };
  });
  const check = Effect.fn("UsageConfig.check")(function* (
    source: UsageLimitSourceConfig,
    before: UsageLimitSourceConfig | undefined,
    hasRequest = false,
  ) {
    const hasKey = hasRequest || !!source.managementKey;
    // A label or enabled change may keep a legacy LAN credential on its existing destination.
    const keep =
      !hasRequest &&
      before &&
      sameSource(source, { ...before, label: source.label, enabled: source.enabled });
    if (
      !validUsageAddress(source.url, (!keep && hasKey) || !!source.managementKeyFile) ||
      (source.managementKeyFile && hasKey) ||
      (source.kind === "cliproxy" && !source.managementKeyFile && !hasKey)
    )
      return yield* invalid();
    if (source.enabled && source.managementKeyFile && !(yield* readKey(source.managementKeyFile)))
      return yield* unavailable();
  });
  const preview = Effect.fn("UsageConfig.preview")(function* (
    input: MtalkConfigUpdateInput,
    caller: ConfigCaller,
  ) {
    const path = input.path?.slice(prefix.length) ?? "";
    const field = /\.(managementKey|managementKeyFile|label|enabled)$/.exec(path)?.[1];
    const slug = field ? path.slice(0, -field.length - 1) : path;
    if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}$/.test(slug) || Object.hasOwn(Object.prototype, slug))
      return yield* invalid();
    const id = UsageLimitSourceId.make(slug);
    const { sources, source: before } = yield* get(id);
    if (field && !before) return yield* invalid();
    if (before && !validUsageAddress(before.url, false)) return yield* invalid();
    if (!field && input.value === null)
      return yield* new MtalkConfigError({
        code: "forbidden",
        message: "Remove a usage source in Settings.",
      });
    const candidate = field ? { ...before, [field]: input.value } : record(input.value);
    const proposed = record(candidate).managementKey;
    let request: typeof requested.Type | undefined;
    const kept = field !== undefined && field !== "managementKey" && field !== "managementKeyFile";
    if (!kept && field !== "managementKeyFile" && proposed !== undefined && proposed !== "") {
      const ref = record(proposed).secretRef;
      if (
        typeof ref !== "string" ||
        !refPattern.test(ref) ||
        Object.keys(record(proposed)).length !== 1
      )
        return yield* plain();
      if (
        !caller.projectId ||
        !caller.requests ||
        caller.runtimeMode !== "full-access" ||
        caller.interactionMode !== "default"
      )
        return yield* unavailable();
      request = { secretRef: SecretRef.make(ref), projectId: caller.projectId };
      yield* caller.requests
        .check({ ref: request.secretRef, projectId: request.projectId })
        .pipe(Effect.mapError(unavailable));
    }
    const fields = {
      ...record(candidate),
      managementKey: kept ? (before?.managementKey ?? "") : "",
    };
    if (field === "managementKey") delete record(fields).managementKeyFile;
    const result = decode(fields);
    if (Option.isNone(result)) return yield* invalid();
    const after = result.value;
    if (
      before &&
      before.managementKeyFile &&
      before.managementKeyFile === after.managementKeyFile &&
      before.url !== after.url
    )
      return yield* invalid();
    if (after.managementKeyFile && !caller.canReadFiles) return yield* unavailable();
    if (!field && before?.managementKey && !request && !after.managementKeyFile && proposed !== "")
      return yield* invalid();
    yield* check(after, before, !!request);
    if (introducesDuplicateUsageHub(sources, { ...sources, [id]: after })) {
      return yield* new MtalkConfigError({
        code: "invalid",
        message: "This hub address is already configured. Edit the existing source instead.",
      });
    }
    return {
      scope: "serverSettings",
      path: prefix + id,
      before: yield* protect(id, before),
      after: yield* protect(id, after, request),
      beforeExists: !!before,
      afterExists: true,
    } satisfies MtalkConfigDiff;
  });
  const matches = Effect.fn("UsageConfig.matches")(function* (path: string, snapshot: unknown) {
    const id = UsageLimitSourceId.make(path.slice(prefix.length));
    const { source } = yield* get(id);
    return sameSource(source, yield* restore(id, snapshot));
  });
  const prepare = Effect.fn("UsageConfig.prepare")(function* (
    diff: MtalkConfigDiff,
    caller: ConfigCaller,
  ) {
    const id = UsageLimitSourceId.make(diff.path.slice(prefix.length));
    const before = yield* restore(id, diff.before);
    const { sources, source } = yield* get(id);
    if (!sameSource(source, before)) return yield* conflict();
    // A second source may have claimed the endpoint since preview. Check before consuming a one-use ref.
    if (diff.afterExists) {
      const proposed = decode({ ...record(diff.after), managementKey: "" });
      if (
        Option.isNone(proposed) ||
        introducesDuplicateUsageHub(sources, { ...sources, [id]: proposed.value })
      )
        return yield* conflict();
    }
    if (record(diff.after).managementKeyFile && !caller.canReadFiles) return yield* unavailable();
    const after = yield* restore(id, diff.after, caller);
    if (after) yield* check(after, before);
    const saved = { ...diff, after: yield* protect(id, after) };
    const write = settings
      .updateSettings({ usageLimitSources: { [id]: after ?? null } }, { id, expected: before })
      .pipe(
        Effect.mapError(() => conflict()),
        Effect.asVoid,
      );
    return { diff: saved, write };
  });
  return { preview, prepare, matches };
});
