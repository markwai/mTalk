import {
  KeybindingsConfig,
  VeloConfigError,
  VeloConfigSchemas,
  VeloProfileConfigureInput,
  ServerSettings,
  ServerSettingsPatch,
  isSecretReference,
  type VeloConfigScope,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { LEGACY_APP_JOURNAL_SALT_SECRET_NAME } from "@t3tools/shared/legacyIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { redactConfiguredUrl } from "@t3tools/shared/httpObservability";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import { makeUsageValidator } from "../usage/validateSources.ts";
import * as ServerConfig from "../../config.ts";
import * as Settings from "../../serverSettings.ts";
import * as Profile from "../remote/FleetProfileService.ts";
import { redactMcpServerSecrets } from "../../mcpServerSecrets.ts";
import { REFERENCE as MCP_ENV_REFERENCE } from "../../mcp/mcpEnvironmentReferences.ts";
import { ResolvedKeybindingFromConfig } from "../../keybindings.ts";
import {
  mapSettingsSecrets,
  mapSettingsSecretValues,
  SECRET_REDACTED,
  withoutRedirectedSecrets,
} from "../../settingsSecrets.ts";
import { configJson, encodeJson } from "./json.ts";
import {
  at,
  atSegments,
  hasPath,
  isSecretKey,
  isStoredMarker,
  isStoredState,
  NON_SECRET_ID_MAP_KEYS,
  record,
  redactScopeRoot,
  replace,
  replaceSegments,
  secretRefSentinel,
  SECRET_REF_SENTINEL_PREFIX,
  segments,
} from "./safety.ts";

const decodeKeybindingsJson = Schema.decodeEffect(Schema.fromJsonString(KeybindingsConfig));
const encodeSettings = Schema.encodeEffect(ServerSettings);
const decodeResolvedKeybindings = Schema.decodeUnknownEffect(
  Schema.Array(ResolvedKeybindingFromConfig),
);
const decodeKeybindings = Schema.decodeUnknownEffect(KeybindingsConfig);
const decodeProfile = Schema.decodeUnknownEffect(VeloProfileConfigureInput);
const decodeSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodeVeloSettingsPatch = Schema.decodeUnknownEffect(VeloConfigSchemas.serverSettings);
const isVeloConfigError = Schema.is(VeloConfigError);

const ENV_PLACEHOLDER_PATTERN = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;
const HAS_MCP_ENV_REF = new RegExp(MCP_ENV_REFERENCE.source);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = Object.entries(a);
  const right = Object.entries(b);
  return (
    left.length === right.length &&
    left.every(([k, v]) => Object.hasOwn(b, k) && sameValue(v, (b as Record<string, unknown>)[k]))
  );
};

function containsString(node: unknown, needle: string): boolean {
  if (typeof node === "string") return node.includes(needle);
  if (Array.isArray(node)) return node.some((entry) => containsString(entry, needle));
  if (isPlainObject(node)) {
    return Object.values(node).some((entry) => containsString(entry, needle));
  }
  return false;
}

// Record patches in ServerSettingsPatch that merge per key and remove entries via null tombstones.
export const NULL_TOMBSTONE_RECORD_KEYS: ReadonlySet<string> = new Set([
  "mcpServers",
  "projectSettingsOverrides",
  "projectAutoPullOverrides",
  "projectAgentBrowserAccessOverrides",
  "projectScriptOverrides",
  "usageLimitSources",
  "textGenerators",
  "secretProviders",
  "usagePriceOverrides",
  "usageModelAliases",
]);

const ENTRY_SCOPED_SECRET_ROOTS: ReadonlySet<string> = new Set([
  ...NULL_TOMBSTONE_RECORD_KEYS,
  "providerInstances",
  "sourceControlHosts",
  "easDeviceHosts",
  "simlockDeviceHosts",
]);

export interface SecretSlotState {
  readonly hash: string;
  readonly hasSecret: boolean;
  readonly slots: ReadonlyMap<string, string>;
}

const mapObservabilityUrls = (
  observability: ServerSettings["observability"],
  f: (url: string, key: keyof ServerSettings["observability"]) => string,
): ServerSettings["observability"] => ({
  otlpTracesUrl: f(observability.otlpTracesUrl, "otlpTracesUrl"),
  otlpMetricsUrl: f(observability.otlpMetricsUrl, "otlpMetricsUrl"),
  otlpLogsUrl: f(observability.otlpLogsUrl, "otlpLogsUrl"),
});

function observeMcpSensitiveValues(
  settings: ServerSettings,
  observe: (slotKey: string, value: string) => void,
): void {
  const visitServer = (
    owner: string,
    serverName: string,
    entry: { readonly transport?: unknown },
  ) => {
    const t = entry.transport;
    if (!isPlainObject(t)) return;
    const visitVars = (kind: string, vars: unknown) => {
      if (!Array.isArray(vars)) return;
      for (const item of vars) {
        if (
          isPlainObject(item) &&
          item.sensitive === true &&
          typeof item.name === "string" &&
          typeof item.value === "string"
        ) {
          observe(`mcp:${owner}:${serverName}:${kind}:${item.name}`, item.value);
        }
      }
    };
    if (t.type === "stdio") visitVars("env", t.env);
    if (t.type === "http") {
      visitVars("header", t.headers);
      if (isPlainObject(t.oauth) && isPlainObject(t.oauth.clientSecret)) {
        const cs = t.oauth.clientSecret;
        if (cs.sensitive === true && typeof cs.value === "string") {
          observe(`mcp:${owner}:${serverName}:oauth:clientSecret`, cs.value);
        }
      }
    }
  };
  for (const [name, server] of Object.entries(settings.mcpServers)) {
    visitServer("env", name, server);
  }
  for (const [projectId, overrides] of Object.entries(settings.projectSettingsOverrides)) {
    for (const [name, server] of Object.entries(overrides.mcpServers ?? {})) {
      visitServer(`project:${projectId}`, name, server);
    }
  }
}

function stripTransientStoredAsFromServers<T extends Readonly<Record<string, unknown>>>(
  servers: T,
): T {
  const stripVar = (item: unknown): unknown => {
    if (!isPlainObject(item) || !Object.hasOwn(item, "storedAs")) return item;
    const { storedAs: _omit, ...rest } = item;
    return rest;
  };
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if (!isPlainObject(server) || !isPlainObject(server.transport)) return [name, server];
      const t = server.transport;
      if (t.type === "stdio" && Array.isArray(t.env)) {
        return [name, { ...server, transport: { ...t, env: t.env.map(stripVar) } }];
      }
      if (t.type === "http") {
        const headers = Array.isArray(t.headers) ? t.headers.map(stripVar) : t.headers;
        const oauth =
          isPlainObject(t.oauth) && isPlainObject(t.oauth.clientSecret)
            ? { ...t.oauth, clientSecret: stripVar(t.oauth.clientSecret) }
            : t.oauth;
        return [
          name,
          {
            ...server,
            transport: { ...t, headers, ...(oauth === undefined ? {} : { oauth }) },
          },
        ];
      }
      return [name, server];
    }),
  ) as T;
}

function stripTransientStoredAs(settings: ServerSettings): ServerSettings {
  return {
    ...settings,
    mcpServers: stripTransientStoredAsFromServers(settings.mcpServers),
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(settings.projectSettingsOverrides).map(([projectId, overrides]) => [
        projectId,
        overrides.mcpServers === undefined
          ? overrides
          : {
              ...overrides,
              mcpServers: stripTransientStoredAsFromServers(overrides.mcpServers),
            },
      ]),
    ) as ServerSettings["projectSettingsOverrides"],
  };
}

function redactServerSettings(
  settings: ServerSettings,
  observeSecret?: (slotKey: string, value: string) => void,
): ServerSettings {
  if (observeSecret !== undefined) observeMcpSensitiveValues(settings, observeSecret);
  const safe = mapSettingsSecrets(settings, (secret) => {
    if (observeSecret !== undefined && secret.sensitive) {
      observeSecret(secret.secretName, secret.value);
    }
    return {
      value: secret.sensitive && secret.value ? SECRET_REDACTED : secret.value,
      redacted: secret.sensitive && (secret.redacted || secret.value.length > 0),
    };
  });
  const observability = mapObservabilityUrls(safe.observability, redactConfiguredUrl);
  return stripTransientStoredAs(redactMcpServerSecrets({ ...safe, observability }));
}

function prepareStoredMarkers(value: unknown, parentKey = ""): unknown {
  if (isStoredState(value)) {
    if (parentKey === "clientSecret") {
      return value.stored
        ? { value: "", sensitive: true, valueRedacted: true }
        : { value: "", sensitive: true };
    }
    return value.stored ? SECRET_REDACTED : "";
  }
  if (Array.isArray(value)) {
    return value.map((entry) => prepareStoredMarkers(entry));
  }
  if (isPlainObject(value)) {
    const valueIsStoredState = Object.hasOwn(value, "value") && isStoredState(value.value);
    const secretStored = isStoredMarker(value.secret) || value.secret === SECRET_REDACTED;
    const isVariableLike =
      (valueIsStoredState || secretStored) &&
      (typeof value.name === "string" ||
        Object.hasOwn(value, "sensitive") ||
        parentKey === "clientSecret");
    if (isVariableLike) {
      const valueStored = valueIsStoredState
        ? (value.value as { readonly stored: boolean }).stored
        : value.value === SECRET_REDACTED;
      const hasLiteralSecretRef = isSecretReference(value.secret);
      const keepLiteralValue =
        !valueIsStoredState && typeof value.value === "string" && value.value !== SECRET_REDACTED;
      const next: Record<string, unknown> = {};
      for (const [name, entry] of Object.entries(value)) {
        if (name === "value" || name === "valueRedacted") continue;
        if (name === "secret") {
          if (hasLiteralSecretRef) {
            next.secret = entry;
          } else if (secretStored) {
            next.secret = { stored: true };
          }
          continue;
        }
        next[name] = prepareStoredMarkers(entry, name);
      }
      next.value = keepLiteralValue ? value.value : "";
      next.sensitive = true;
      if (valueStored && !hasLiteralSecretRef && !secretStored && !keepLiteralValue) {
        next.valueRedacted = true;
      }
      return next;
    }
    return Object.fromEntries(
      Object.entries(value).map(([name, entry]) => [name, prepareStoredMarkers(entry, name)]),
    );
  }
  return value;
}

function restoreEchoedProviderSecretRefs(
  currentRaw: ServerSettings,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  if (!isPlainObject(patch.providerInstances)) return patch;
  const nextInstances = Object.fromEntries(
    Object.entries(patch.providerInstances).map(([instanceId, instance]) => {
      if (!isPlainObject(instance) || !Array.isArray(instance.environment)) {
        return [instanceId, instance];
      }
      const existingRefs = new Map<string, unknown>();
      for (const variable of currentRaw.providerInstances[instanceId as never]?.environment ?? []) {
        if (isSecretReference(variable.value)) {
          existingRefs.set(variable.name, variable.value);
        }
      }
      const nextEnv = instance.environment.map((item) => {
        if (!isPlainObject(item) || typeof item.name !== "string") return item;
        const existing = existingRefs.get(item.name);
        if (isStoredMarker(item.secret) || item.secret === SECRET_REDACTED) {
          if (existing === undefined) {
            throw new VeloConfigError({
              code: "invalid",
              message:
                "Cannot use { stored: true } because no vault reference is currently stored for this variable.",
            });
          }
          const { secret: _omitSecret, valueRedacted: _omitRedacted, ...rest } = item;
          return { ...rest, value: "", sensitive: true, secret: existing };
        }
        if (
          item.secret === undefined &&
          item.valueRedacted === true &&
          item.value === "" &&
          existing !== undefined
        ) {
          const { valueRedacted: _omitRedacted, ...rest } = item;
          return { ...rest, value: "", sensitive: true, secret: existing };
        }
        return item;
      });
      return [instanceId, { ...instance, environment: nextEnv }];
    }),
  );
  return { ...patch, providerInstances: nextInstances };
}

function isPlaintextCredentialValue(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !ENV_PLACEHOLDER_PATTERN.test(value);
}

function normalizeVariableObject(
  item: unknown,
  options: { readonly alwaysSensitive?: boolean } = {},
): unknown {
  if (!isPlainObject(item)) return item;
  const val = item.value;
  if (val === SECRET_REDACTED || isStoredMarker(val)) {
    if (isSecretReference(item.secret)) {
      const { valueRedacted: _omit, ...rest } = item;
      return { ...rest, value: "", sensitive: true };
    }
    return { ...item, value: "", sensitive: true, valueRedacted: true };
  }
  if (isStoredState(val) && !val.stored) {
    const { valueRedacted: _omit, secret: _omitSecret, ...rest } = item;
    return { ...rest, value: "" };
  }
  if (typeof val === "string" && val.length > 0) {
    const { valueRedacted: _omit, secret: _omitSecret, ...rest } = item;
    const autoSensitive =
      options.alwaysSensitive === true ||
      (typeof item.name === "string" && isSecretKey(item.name) && isPlaintextCredentialValue(val));
    return autoSensitive ? { ...rest, sensitive: true } : rest;
  }
  if (isSecretReference(val)) {
    const { valueRedacted: _omit, secret: _omitSecret, ...rest } = item;
    return { ...rest, value: val, sensitive: true };
  }
  return item;
}

function enforceMcpEntrySensitivity(entry: unknown): unknown {
  if (!isPlainObject(entry)) return entry;
  const t = entry.transport;
  if (!isPlainObject(t)) return entry;
  const normalizeVars = (vars: unknown) =>
    Array.isArray(vars) ? vars.map((item) => normalizeVariableObject(item)) : vars;
  if (t.type === "stdio") {
    return { ...entry, transport: { ...t, env: normalizeVars(t.env) } };
  }
  if (t.type === "http") {
    const oauth = isPlainObject(t.oauth) ? t.oauth : undefined;
    const nextOauth =
      oauth !== undefined && oauth.clientSecret !== undefined
        ? {
            ...oauth,
            clientSecret: normalizeVariableObject(oauth.clientSecret, { alwaysSensitive: true }),
          }
        : t.oauth;
    return {
      ...entry,
      transport: {
        ...t,
        headers: normalizeVars(t.headers),
        ...(nextOauth === undefined ? {} : { oauth: nextOauth }),
      },
    };
  }
  return entry;
}

function enforcePatchSensitivity(patch: Record<string, unknown>): Record<string, unknown> {
  const next = { ...patch };
  if (isPlainObject(next.mcpServers)) {
    next.mcpServers = Object.fromEntries(
      Object.entries(next.mcpServers).map(([name, server]) => [
        name,
        enforceMcpEntrySensitivity(server),
      ]),
    );
  }
  if (isPlainObject(next.providerInstances)) {
    next.providerInstances = Object.fromEntries(
      Object.entries(next.providerInstances).map(([id, instance]) => {
        if (!isPlainObject(instance) || !Array.isArray(instance.environment)) {
          return [id, instance];
        }
        return [
          id,
          {
            ...instance,
            environment: instance.environment.map((item) => normalizeVariableObject(item)),
          },
        ];
      }),
    );
  }
  if (isPlainObject(next.projectSettingsOverrides)) {
    next.projectSettingsOverrides = Object.fromEntries(
      Object.entries(next.projectSettingsOverrides).map(([projectId, overrides]) => {
        if (!isPlainObject(overrides) || !isPlainObject(overrides.mcpServers)) {
          return [projectId, overrides];
        }
        return [
          projectId,
          {
            ...overrides,
            mcpServers: Object.fromEntries(
              Object.entries(overrides.mcpServers).map(([name, server]) => [
                name,
                enforceMcpEntrySensitivity(server),
              ]),
            ),
          },
        ];
      }),
    );
  }
  return next;
}

function buildRecordPatch(
  oldMap: Record<string, unknown>,
  incoming: Record<string, unknown>,
  replaceMap = false,
): Record<string, unknown> {
  // Normal whole-map updates merge per key (matching ServerSettingsPatch); explicit null entries
  // remove individual entries, while replaceMap (used on Undo) tombstones omitted keys.
  if (!replaceMap || Object.values(incoming).some((entry) => entry === null)) {
    return incoming;
  }
  return {
    ...Object.fromEntries(
      Object.keys(oldMap)
        .filter((name) => !(name in incoming))
        .map((name) => [name, null]),
    ),
    ...incoming,
  };
}

function clearSourceControlHostFields(oldHost: Record<string, unknown>): Record<string, unknown> {
  const cleared: Record<string, unknown> = {};
  for (const [field, oldVal] of Object.entries(oldHost)) {
    if (isPlainObject(oldVal) && !isSecretReference(oldVal)) {
      cleared[field] = {};
    } else if (typeof oldVal === "string" || isSecretReference(oldVal)) {
      cleared[field] = "";
    }
  }
  return cleared;
}

function buildSourceControlHostsPatch(
  oldHosts: Record<string, unknown>,
  nextHosts: Record<string, unknown>,
  clearOmitted: boolean,
): Record<string, unknown> {
  if (!clearOmitted) return nextHosts;
  const out: Record<string, unknown> = { ...nextHosts };
  for (const [kind, oldEntry] of Object.entries(oldHosts)) {
    if (!isPlainObject(oldEntry)) continue;
    const nextEntry = nextHosts[kind];
    if (!isPlainObject(nextEntry)) {
      out[kind] = clearSourceControlHostFields(oldEntry);
      continue;
    }
    const mergedHost: Record<string, unknown> = { ...nextEntry };
    for (const [field, oldVal] of Object.entries(oldEntry)) {
      if (!(field in mergedHost)) {
        if (isPlainObject(oldVal) && !isSecretReference(oldVal)) {
          mergedHost[field] = {};
        } else if (typeof oldVal === "string" || isSecretReference(oldVal)) {
          mergedHost[field] = "";
        }
        continue;
      }
      if (
        field === "tokens" &&
        isPlainObject(oldVal) &&
        !isSecretReference(oldVal) &&
        isPlainObject(mergedHost.tokens) &&
        !isSecretReference(mergedHost.tokens) &&
        Object.keys(mergedHost.tokens).length > 0
      ) {
        const nextTokens: Record<string, unknown> = { ...mergedHost.tokens };
        const nextLower = new Set(Object.keys(nextTokens).map((h) => h.trim().toLowerCase()));
        for (const oldHostKey of Object.keys(oldVal)) {
          if (!nextLower.has(oldHostKey.trim().toLowerCase())) {
            nextTokens[oldHostKey] = "";
          }
        }
        mergedHost.tokens = nextTokens;
      }
    }
    out[kind] = mergedHost;
  }
  return out;
}

function hasDuplicateSensitiveVars(
  vars: ReadonlyArray<{ readonly name: string; readonly sensitive: boolean }> | undefined,
): boolean {
  if (!vars || vars.length < 2) return false;
  const seen = new Map<string, { count: number; hasSensitive: boolean }>();
  for (const variable of vars) {
    const entry = seen.get(variable.name) ?? { count: 0, hasSensitive: false };
    entry.count += 1;
    if (variable.sensitive) entry.hasSensitive = true;
    seen.set(variable.name, entry);
    if (entry.count > 1 && entry.hasSensitive) return true;
  }
  return false;
}

function hasDuplicateSecretVariableNames(
  settings: ServerSettings,
  touchedPatch: Record<string, unknown>,
  checkAll = false,
): boolean {
  const providerIds = checkAll
    ? Object.keys(settings.providerInstances)
    : Object.keys(record(touchedPatch.providerInstances));
  for (const id of providerIds) {
    if (hasDuplicateSensitiveVars(settings.providerInstances[id as never]?.environment)) {
      return true;
    }
  }
  const checkServer = (entry: { readonly transport?: unknown } | undefined) => {
    const t = entry?.transport;
    if (!isPlainObject(t)) return false;
    if (t.type === "stdio") {
      return hasDuplicateSensitiveVars(
        t.env as ReadonlyArray<{ readonly name: string; readonly sensitive: boolean }>,
      );
    }
    if (t.type === "http") {
      return hasDuplicateSensitiveVars(
        t.headers as ReadonlyArray<{ readonly name: string; readonly sensitive: boolean }>,
      );
    }
    return false;
  };
  const serverNames = checkAll
    ? Object.keys(settings.mcpServers)
    : Object.keys(record(touchedPatch.mcpServers));
  for (const name of serverNames) {
    if (checkServer(settings.mcpServers[name as never])) return true;
  }
  const projectIds = checkAll
    ? Object.keys(settings.projectSettingsOverrides)
    : Object.keys(record(touchedPatch.projectSettingsOverrides));
  for (const projectId of projectIds) {
    const overrides = settings.projectSettingsOverrides[projectId as never];
    const touchedServers = checkAll
      ? Object.keys(overrides?.mcpServers ?? {})
      : Object.keys(
          record(record(record(touchedPatch.projectSettingsOverrides)[projectId]).mcpServers),
        );
    for (const name of touchedServers) {
      if (checkServer(overrides?.mcpServers?.[name as never])) return true;
    }
  }
  return false;
}

function collectUnredactedSecretPaths(
  node: unknown,
  out: Map<string, string>,
  path = "",
  key = "",
  options: {
    readonly inheritSecret?: boolean;
    readonly skipKey?: boolean;
    readonly usageSource?: boolean;
  } = {},
): void {
  const isSecretLeaf = options.inheritSecret === true || (!options.skipKey && isSecretKey(key));
  if (typeof node === "string") {
    if (
      isSecretLeaf &&
      node.length > 0 &&
      node !== SECRET_REDACTED &&
      !ENV_PLACEHOLDER_PATTERN.test(node)
    ) {
      out.set(path, node);
    }
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      collectUnredactedSecretPaths(node[i], out, path ? `${path}.${i}` : String(i), "", {
        inheritSecret: isSecretLeaf,
      });
    }
    return;
  }
  if (isPlainObject(node)) {
    if (isSecretReference(node)) return;
    // Reject unsupported sensitive/secret-named variable rows that survived redactServerSettings with plaintext values.
    if (
      typeof node.value === "string" &&
      node.value.length > 0 &&
      node.value !== SECRET_REDACTED &&
      !ENV_PLACEHOLDER_PATTERN.test(node.value) &&
      (node.sensitive === true ||
        key === "clientSecret" ||
        (typeof node.name === "string" && isSecretKey(node.name)))
    ) {
      out.set(path ? `${path}.value` : "value", node.value);
    }
    const childInherit =
      isSecretLeaf &&
      !ENTRY_SCOPED_SECRET_ROOTS.has(key) &&
      !NON_SECRET_ID_MAP_KEYS.has(key) &&
      key !== "clientSecret";
    const childSkipKey = ENTRY_SCOPED_SECRET_ROOTS.has(key) || NON_SECRET_ID_MAP_KEYS.has(key);
    for (const [childKey, entry] of Object.entries(node)) {
      collectUnredactedSecretPaths(entry, out, path ? `${path}.${childKey}` : childKey, childKey, {
        inheritSecret: childInherit,
        skipKey: childSkipKey || (options.usageSource === true && childKey === "managementKeyFile"),
        usageSource: key === "usageLimitSources",
      });
    }
  }
}

function hasNewUnredactedSecrets(beforeRoot: unknown, afterRoot: unknown): boolean {
  const before = new Map<string, string>();
  const after = new Map<string, string>();
  collectUnredactedSecretPaths(beforeRoot, before);
  collectUnredactedSecretPaths(afterRoot, after);
  for (const [path, value] of after) {
    if (before.get(path) !== value) return true;
  }
  return false;
}

function stripMcpValueRedactedFromServers<T extends Readonly<Record<string, unknown>>>(
  servers: T,
): T {
  const stripVar = (item: unknown): unknown => {
    if (!isPlainObject(item) || !Object.hasOwn(item, "valueRedacted")) return item;
    const { valueRedacted: _omit, ...rest } = item;
    return rest;
  };
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if (!isPlainObject(server) || !isPlainObject(server.transport)) return [name, server];
      const t = server.transport;
      if (t.type === "stdio" && Array.isArray(t.env)) {
        return [name, { ...server, transport: { ...t, env: t.env.map(stripVar) } }];
      }
      if (t.type === "http") {
        const headers = Array.isArray(t.headers) ? t.headers.map(stripVar) : t.headers;
        const oauth =
          isPlainObject(t.oauth) && isPlainObject(t.oauth.clientSecret)
            ? { ...t.oauth, clientSecret: stripVar(t.oauth.clientSecret) }
            : t.oauth;
        return [
          name,
          {
            ...server,
            transport: { ...t, headers, ...(oauth === undefined ? {} : { oauth }) },
          },
        ];
      }
      return [name, server];
    }),
  ) as T;
}

function collectStrayRedactedMarkers(settings: ServerSettings): Set<string> {
  // Blank every real secretSetting field and real MCP/provider variable redaction flag;
  // any remaining SECRET_REDACTED or valueRedacted:true lives in an unsupported field.
  const strippedFields = mapSettingsSecrets(settings, () => ({ value: "", redacted: false }));
  const stripped: ServerSettings = {
    ...strippedFields,
    mcpServers: stripMcpValueRedactedFromServers(strippedFields.mcpServers),
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(strippedFields.projectSettingsOverrides).map(([projectId, overrides]) => [
        projectId,
        overrides.mcpServers === undefined
          ? overrides
          : {
              ...overrides,
              mcpServers: stripMcpValueRedactedFromServers(overrides.mcpServers),
            },
      ]),
    ) as ServerSettings["projectSettingsOverrides"],
  };
  const out = new Set<string>();
  const walk = (node: unknown, path = ""): void => {
    if (node === SECRET_REDACTED) {
      out.add(path);
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], path ? `${path}.${i}` : String(i));
      }
      return;
    }
    if (isPlainObject(node)) {
      if (node.valueRedacted === true) {
        out.add(path ? `${path}.valueRedacted` : "valueRedacted");
      }
      for (const [k, v] of Object.entries(node)) {
        walk(v, path ? `${path}.${k}` : k);
      }
    }
  };
  walk(stripped);
  return out;
}

function hasNewStrayRedactedMarkers(beforeSafe: ServerSettings, applied: ServerSettings): boolean {
  const before = collectStrayRedactedMarkers(beforeSafe);
  const after = collectStrayRedactedMarkers(applied);
  for (const path of after) {
    if (!before.has(path)) return true;
  }
  return false;
}

function collectExistingSecretSlots(settings: ServerSettings): {
  readonly fields: ReadonlySet<string>;
  readonly mcp: ReadonlySet<string>;
} {
  const fields = new Set<string>();
  mapSettingsSecrets(settings, (secret) => {
    if (secret.sensitive && (secret.value.length > 0 || secret.redacted)) {
      fields.add(secret.secretName);
    }
    return { value: secret.value, redacted: secret.redacted };
  });
  mapSettingsSecretValues(settings, (value, secretName) => {
    if (isSecretReference(value)) fields.add(secretName);
    return value;
  });
  const mcp = new Set<string>();
  const visitServer = (
    owner: string,
    serverName: string,
    entry: { readonly transport?: unknown },
  ) => {
    const t = entry.transport;
    if (!isPlainObject(t)) return;
    const visitVars = (kind: string, vars: unknown) => {
      if (!Array.isArray(vars)) return;
      for (const item of vars) {
        if (
          isPlainObject(item) &&
          item.sensitive === true &&
          typeof item.name === "string" &&
          ((typeof item.value === "string" && item.value.length > 0) || item.valueRedacted === true)
        ) {
          mcp.add(`mcp:${owner}:${serverName}:${kind}:${item.name}`);
        }
      }
    };
    if (t.type === "stdio") visitVars("env", t.env);
    if (t.type === "http") {
      visitVars("header", t.headers);
      if (isPlainObject(t.oauth) && isPlainObject(t.oauth.clientSecret)) {
        const cs = t.oauth.clientSecret;
        if (
          cs.sensitive === true &&
          ((typeof cs.value === "string" && cs.value.length > 0) || cs.valueRedacted === true)
        ) {
          mcp.add(`mcp:${owner}:${serverName}:oauth:clientSecret`);
        }
      }
    }
  };
  for (const [name, server] of Object.entries(settings.mcpServers)) {
    visitServer("env", name, server);
  }
  for (const [projectId, overrides] of Object.entries(settings.projectSettingsOverrides)) {
    for (const [name, server] of Object.entries(overrides.mcpServers ?? {})) {
      visitServer(`project:${projectId}`, name, server);
    }
  }
  return { fields, mcp };
}

function hasUnmatchedKeepMarker(currentRaw: ServerSettings, applied: ServerSettings): boolean {
  const existing = collectExistingSecretSlots(currentRaw);
  let unmatched = false;
  mapSettingsSecrets(applied, (secret) => {
    if (secret.sensitive && secret.redacted && !existing.fields.has(secret.secretName)) {
      unmatched = true;
    }
    return { value: secret.value, redacted: secret.redacted };
  });
  if (unmatched) return true;
  const checkServer = (
    owner: string,
    serverName: string,
    entry: { readonly transport?: unknown },
  ): boolean => {
    const t = entry.transport;
    if (!isPlainObject(t)) return false;
    const checkVars = (kind: string, vars: unknown): boolean => {
      if (!Array.isArray(vars)) return false;
      for (const item of vars) {
        if (
          isPlainObject(item) &&
          item.sensitive === true &&
          typeof item.name === "string" &&
          item.value === "" &&
          item.valueRedacted === true
        ) {
          const storedAs = isPlainObject(item.storedAs) ? item.storedAs : undefined;
          const srcServer = typeof storedAs?.server === "string" ? storedAs.server : serverName;
          const srcVar = typeof storedAs?.variable === "string" ? storedAs.variable : item.name;
          if (!existing.mcp.has(`mcp:${owner}:${srcServer}:${kind}:${srcVar}`)) return true;
        }
      }
      return false;
    };
    if (t.type === "stdio") return checkVars("env", t.env);
    if (t.type === "http") {
      if (checkVars("header", t.headers)) return true;
      if (isPlainObject(t.oauth) && isPlainObject(t.oauth.clientSecret)) {
        const cs = t.oauth.clientSecret;
        if (cs.sensitive === true && cs.value === "" && cs.valueRedacted === true) {
          const storedAs = isPlainObject(cs.storedAs) ? cs.storedAs : undefined;
          const srcServer = typeof storedAs?.server === "string" ? storedAs.server : serverName;
          if (!existing.mcp.has(`mcp:${owner}:${srcServer}:oauth:clientSecret`)) return true;
        }
      }
    }
    return false;
  };
  for (const [name, server] of Object.entries(applied.mcpServers)) {
    if (checkServer("env", name, server)) return true;
  }
  for (const [projectId, overrides] of Object.entries(applied.projectSettingsOverrides)) {
    for (const [name, server] of Object.entries(overrides.mcpServers ?? {})) {
      if (checkServer(`project:${projectId}`, name, server)) return true;
    }
  }
  return false;
}

function clearParentSecretOnExplicitEmpty(
  candidate: unknown,
  path: string,
  prepared: unknown,
  restoreNonSensitive = false,
): unknown {
  const parts = segments(path);
  if (parts.length < 2 || parts.at(-1) !== "value") return candidate;
  const parentPath = parts.slice(0, -1).join(".");
  const parent = at(candidate, parentPath);
  if (!isPlainObject(parent)) return candidate;
  const shouldRestoreNonSensitive =
    restoreNonSensitive &&
    typeof prepared === "string" &&
    parts.at(-2) !== "clientSecret" &&
    parent.sensitive === true;
  if (prepared !== "" && !shouldRestoreNonSensitive) return candidate;
  if (parent.valueRedacted !== true && parent.secret === undefined && !shouldRestoreNonSensitive) {
    return candidate;
  }
  const { valueRedacted: _omit, secret: _omitSecret, ...rest } = parent;
  return replace(
    candidate,
    parentPath,
    shouldRestoreNonSensitive ? { ...rest, sensitive: false } : rest,
  );
}

function restoreNonSensitiveValueOnSensitiveUndo(
  scope: "serverSettings" | "mcpServers",
  path: string,
  currentRaw: ServerSettings,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const parts = segments(path);
  if (parts.length < 2 || parts.at(-1) !== "sensitive") return patch;
  const parentParts = parts.slice(0, -1);
  const rawRoot = scope === "mcpServers" ? currentRaw.mcpServers : currentRaw;
  const rawParent = atSegments(rawRoot, parentParts);
  if (
    !isPlainObject(rawParent) ||
    typeof rawParent.name !== "string" ||
    typeof rawParent.value !== "string" ||
    isSecretKey(rawParent.name)
  ) {
    return patch;
  }
  const patchParentParts = scope === "mcpServers" ? ["mcpServers", ...parentParts] : parentParts;
  const patchedParent = atSegments(patch, patchParentParts);
  if (!isPlainObject(patchedParent) || patchedParent.sensitive !== false) return patch;
  const { valueRedacted: _omit, ...rest } = patchedParent;
  return replaceSegments(patch, patchParentParts, {
    ...rest,
    value: rawParent.value,
    sensitive: false,
  }) as Record<string, unknown>;
}

function markSensitiveAtSecretPaths(
  candidate: unknown,
  configPath: string,
  secretPaths: ReadonlyArray<ReadonlyArray<string>> | undefined,
): unknown {
  if (!secretPaths || secretPaths.length === 0) return candidate;
  const baseParts = segments(configPath);
  let next = candidate;
  for (const subParts of secretPaths) {
    const parts = [...baseParts, ...subParts];
    if (parts.length === 0) continue;
    const leaf = parts.at(-1);
    if (leaf === "value" && parts.length >= 2) {
      const parentParts = parts.slice(0, -1);
      const parent = atSegments(next, parentParts);
      if (
        isPlainObject(parent) &&
        (typeof parent.name === "string" ||
          parts.at(-2) === "clientSecret" ||
          Object.hasOwn(parent, "sensitive"))
      ) {
        const { valueRedacted: _omit, secret: _omitSecret, ...rest } = parent;
        next = replaceSegments(next, parentParts, { ...rest, sensitive: true });
      }
    } else if (leaf === "clientSecret") {
      const currentVal = atSegments(next, parts);
      if (typeof currentVal === "string") {
        next = replaceSegments(next, parts, { value: currentVal, sensitive: true });
      }
    }
  }
  return next;
}

function buildSettingsPatch(
  scope: "serverSettings" | "mcpServers",
  path: string,
  current: unknown,
  prepared: unknown,
  options?: {
    readonly secretPaths?: ReadonlyArray<ReadonlyArray<string>>;
    readonly replaceMap?: boolean;
    readonly restoreNonSensitive?: boolean;
  },
): Record<string, unknown> {
  const secretPaths = options?.secretPaths;
  const replaceMap = options?.replaceMap === true;
  const restoreNonSensitive = options?.restoreNonSensitive === true;
  if (scope === "mcpServers") {
    if (!path) {
      if (!isPlainObject(prepared)) return { mcpServers: prepared };
      const marked = markSensitiveAtSecretPaths(prepared, "", secretPaths);
      return { mcpServers: buildRecordPatch(record(current), record(marked), replaceMap) };
    }
    const next = markSensitiveAtSecretPaths(
      clearParentSecretOnExplicitEmpty(
        replace(current, path, prepared),
        path,
        prepared,
        restoreNonSensitive,
      ),
      path,
      secretPaths,
    );
    return { mcpServers: buildRecordPatch(record(current), record(next), true) };
  }
  const parts = segments(path);
  const top = parts[0]!;
  if (parts.length === 1 && NULL_TOMBSTONE_RECORD_KEYS.has(top)) {
    if (!isPlainObject(prepared)) return { [top]: prepared };
    const marked = markSensitiveAtSecretPaths(prepared, "", secretPaths);
    return { [top]: buildRecordPatch(record(record(current)[top]), record(marked), replaceMap) };
  }
  const next = markSensitiveAtSecretPaths(
    clearParentSecretOnExplicitEmpty(
      replace(current, path, prepared),
      path,
      prepared,
      restoreNonSensitive,
    ),
    path,
    secretPaths,
  );
  const topValue = at(next, top);
  if (top === "sourceControlHosts") {
    const oldHosts = record(record(current).sourceControlHosts);
    if (!isPlainObject(topValue)) return { sourceControlHosts: topValue };
    const clearOmitted = replaceMap || (parts.length >= 2 && prepared === undefined);
    return {
      sourceControlHosts: buildSourceControlHostsPatch(oldHosts, topValue, clearOmitted),
    };
  }
  if (NULL_TOMBSTONE_RECORD_KEYS.has(top)) {
    const oldMap = record(record(current)[top]);
    const nextMap = record(topValue);
    return {
      [top]: {
        ...Object.fromEntries(
          Object.keys(oldMap)
            .filter((name) => !(name in nextMap))
            .map((name) => [name, null]),
        ),
        ...nextMap,
      },
    };
  }
  return { [top]: topValue };
}

const SECRET_SLOT_TAG = "__mtalkSecretSlot";
const SECRET_HASH_KEY_TAG = "__mtalkSecretHashKey";

function collectTaggedSecrets(
  node: unknown,
  out: Array<readonly [slotKey: string, hashKey: string, value: string]>,
): void {
  if (node === null || node === undefined || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const entry of node) collectTaggedSecrets(entry, out);
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj[SECRET_SLOT_TAG] === "string" && typeof obj.value === "string") {
    const hashKey =
      typeof obj[SECRET_HASH_KEY_TAG] === "string"
        ? obj[SECRET_HASH_KEY_TAG]
        : obj[SECRET_SLOT_TAG];
    out.push([obj[SECRET_SLOT_TAG], hashKey, obj.value]);
    return;
  }
  for (const entry of Object.values(obj)) collectTaggedSecrets(entry, out);
}

function tagMcpServerSecrets(
  owner: string,
  servers: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(servers).map(([name, server]) => {
      if (!isPlainObject(server) || !isPlainObject(server.transport)) {
        return [name, server];
      }
      const t = server.transport;
      const tagVars = (kind: string, vars: unknown) => {
        if (!Array.isArray(vars)) return vars;
        const counts = new Map<string, number>();
        return vars.map((item, index) => {
          if (
            isPlainObject(item) &&
            typeof item.name === "string" &&
            typeof item.value === "string" &&
            (item.sensitive === true ||
              HAS_MCP_ENV_REF.test(item.value) ||
              (isSecretKey(item.name) && isPlaintextCredentialValue(item.value)))
          ) {
            const seen = (counts.get(item.name) ?? 0) + 1;
            counts.set(item.name, seen);
            const suffix = seen === 1 ? "" : `#${seen}`;
            return {
              ...item,
              value: {
                [SECRET_SLOT_TAG]: `mcp:${owner}:${name}:${kind}:${item.name}${suffix}`,
                [SECRET_HASH_KEY_TAG]: `mcp:${owner}:${name}:${kind}:${index}:${item.name}`,
                value: item.value,
              },
            };
          }
          return item;
        });
      };
      if (t.type === "stdio") {
        return [name, { ...server, transport: { ...t, env: tagVars("env", t.env) } }];
      }
      if (t.type === "http") {
        const oauth = isPlainObject(t.oauth) ? t.oauth : undefined;
        const cs = isPlainObject(oauth?.clientSecret) ? oauth.clientSecret : undefined;
        const nextOauth =
          oauth !== undefined &&
          cs !== undefined &&
          typeof cs.value === "string" &&
          (cs.sensitive === true ||
            HAS_MCP_ENV_REF.test(cs.value) ||
            isPlaintextCredentialValue(cs.value))
            ? {
                ...oauth,
                clientSecret: {
                  ...cs,
                  value: {
                    [SECRET_SLOT_TAG]: `mcp:${owner}:${name}:oauth:clientSecret`,
                    value: cs.value,
                  },
                },
              }
            : t.oauth;
        return [
          name,
          {
            ...server,
            transport: {
              ...t,
              headers: tagVars("header", t.headers),
              ...(nextOauth === undefined ? {} : { oauth: nextOauth }),
            },
          },
        ];
      }
      return [name, server];
    }),
  );
}

export function secretScopePath(scope: VeloConfigScope, configPath: string): string {
  const parts = segments(configPath);
  if (scope === "mcpServers") return parts.length >= 1 ? parts[0]! : "";
  if (scope === "serverSettings") {
    // Removing a secretProvider clears references to it anywhere in settings.
    if (parts[0] === "secretProviders") return "";
    if (parts.length >= 2 && ENTRY_SCOPED_SECRET_ROOTS.has(parts[0]!)) {
      return `${parts[0]}.${parts[1]}`;
    }
  }
  return configPath;
}

export interface ExpectedEntrySnapshot {
  readonly path: string;
  readonly value: unknown;
  readonly exists: boolean;
  readonly expectedSecretHash?: string;
  readonly rejectSecretPresent?: boolean;
  readonly conflictMessage?: string;
}

export interface WriteSecretSnapshots {
  readonly beforeSecret: SecretSlotState;
  readonly afterSecret: SecretSlotState;
}

const EMPTY_SECRET_STATE: SecretSlotState = { hash: "", hasSecret: false, slots: new Map() };

export class ConfigBackend extends Context.Service<
  ConfigBackend,
  {
    readonly read: (scope: VeloConfigScope) => Effect.Effect<unknown, VeloConfigError>;
    readonly validate: (
      scope: VeloConfigScope,
      path: string,
      value: unknown,
      options?: {
        readonly expectedSentinels?: ReadonlySet<string>;
        readonly canReadFiles?: boolean;
        readonly secretPaths?: ReadonlyArray<ReadonlyArray<string>>;
        readonly replaceMap?: boolean;
      },
    ) => Effect.Effect<unknown, VeloConfigError>;
    readonly write: (
      scope: VeloConfigScope,
      path: string,
      value: unknown,
      options?: {
        readonly secretPaths?: ReadonlyArray<ReadonlyArray<string>>;
        readonly replaceMap?: boolean;
        readonly expectedEntry?: ExpectedEntrySnapshot;
        readonly verifyAccess?: Effect.Effect<void, VeloConfigError>;
      },
    ) => Effect.Effect<WriteSecretSnapshots, VeloConfigError>;
    readonly secretState: (
      scope: VeloConfigScope,
      path: string,
    ) => Effect.Effect<SecretSlotState, VeloConfigError>;
  }
>()("t3/velo/app/ConfigBackend") {}

const storageError = (cause: unknown) =>
  new VeloConfigError({
    code: "storage",
    message: "Could not read or save this config. Check Settings and retry.",
    cause,
  });
const invalid = (cause: unknown) =>
  isVeloConfigError(cause)
    ? cause
    : new VeloConfigError({
        code: "invalid",
        message: "Config does not match the running version's schema. Use velo_config_schema.",
        cause,
      });
const invalidSecretTarget = () =>
  new VeloConfigError({
    code: "invalid",
    message: "Secrets and secretRefs can only be used in secret settings fields.",
  });
const tryPatch = <A>(fn: () => A) => Effect.try({ try: fn, catch: invalid });

export const layer = Layer.effect(
  ConfigBackend,
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const validateUsage = yield* makeUsageValidator;
    const profile = yield* Profile.FleetProfileService;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const mac = yield* Mac.Mac;
    const secretStoreOption = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
    let saltBytes: Uint8Array = new TextEncoder().encode("velo-app-journal-fallback-salt");
    if (Option.isSome(secretStoreOption)) {
      const store = secretStoreOption.value;
      const existing = yield* store.get("velo-app-journal-salt").pipe(
        Effect.filterOrElse(Option.isSome, () => store.get(LEGACY_APP_JOURNAL_SALT_SECRET_NAME)),
        Effect.mapError(storageError),
      );
      saltBytes = Option.isSome(existing)
        ? existing.value
        : yield* store
            .getOrCreateRandom("velo-app-journal-salt", 32)
            .pipe(Effect.mapError(storageError));
    }
    const hmacKey = yield* Mac.key(Mac.hmacSha256, saltBytes).pipe(Effect.mapError(storageError));

    const read = Effect.fn("VeloConfigService.backendRead")(function* (scope: VeloConfigScope) {
      if (scope === "keybindings") {
        if (!(yield* fs.exists(config.keybindingsConfigPath).pipe(Effect.mapError(storageError))))
          return [];
        const text = yield* fs
          .readFileString(config.keybindingsConfigPath)
          .pipe(Effect.mapError(storageError));
        return yield* decodeKeybindingsJson(text).pipe(Effect.mapError(invalid));
      }
      if (scope === "fleetProfile") {
        const state = yield* profile.status().pipe(Effect.mapError(storageError));
        return {
          githubClientId: state.githubClientId,
          githubAppSlug: state.githubAppSlug,
          configRepoFullName: state.configRepo?.fullName ?? null,
          requireDeviceApproval: state.requireDeviceApproval,
        };
      }
      const state = yield* settings.getSettings.pipe(Effect.mapError(storageError));
      const encoded = yield* encodeSettings(redactServerSettings(state)).pipe(
        Effect.mapError(storageError),
      );
      return scope === "mcpServers" ? encoded.mcpServers : encoded;
    });

    const validate = Effect.fn("VeloConfigService.backendValidate")(function* (
      scope: VeloConfigScope,
      path: string,
      value: unknown,
      options?: {
        readonly expectedSentinels?: ReadonlySet<string>;
        readonly canReadFiles?: boolean;
        readonly secretPaths?: ReadonlyArray<ReadonlyArray<string>>;
        readonly replaceMap?: boolean;
      },
    ) {
      const expectedSentinels = options?.expectedSentinels;
      const secretPaths = options?.secretPaths;
      const replaceMap = options?.replaceMap === true;
      const sentinelCount = expectedSentinels?.size ?? 0;
      const leafKey = path.split(".").at(-1) ?? "";
      const prepared = prepareStoredMarkers(value, leafKey);
      if (scope === "keybindings") {
        if (sentinelCount > 0) return yield* invalidSecretTarget();
        const current = yield* read(scope);
        const candidate = yield* tryPatch(() => replace(current, path, prepared));
        const decoded = yield* decodeKeybindings(candidate, {
          onExcessProperty: "error",
        }).pipe(Effect.mapError(invalid));
        yield* decodeResolvedKeybindings(decoded).pipe(Effect.mapError(invalid));
        return path ? (hasPath(decoded, path) ? at(decoded, path) : undefined) : decoded;
      }
      if (scope === "fleetProfile") {
        if (sentinelCount > 0) return yield* invalidSecretTarget();
        const current = yield* read(scope);
        const candidate = yield* tryPatch(() => replace(current, path, prepared));
        const decoded = yield* decodeProfile(candidate, {
          onExcessProperty: "error",
        }).pipe(Effect.mapError(invalid));
        const state = yield* profile.status().pipe(Effect.mapError(storageError));
        if (
          decoded.configRepoFullName &&
          !state.availableRepos.some((repo) => repo.fullName === decoded.configRepoFullName)
        )
          return yield* new VeloConfigError({
            code: "invalid",
            message: "Choose a config repository available in Settings → Fleet.",
          });
        const normalized = {
          ...decoded,
          githubClientId: decoded.githubClientId?.trim() || null,
          githubAppSlug: decoded.githubAppSlug?.trim() || null,
        };
        return path ? (hasPath(normalized, path) ? at(normalized, path) : undefined) : normalized;
      }
      const currentRaw = yield* settings.getSettings.pipe(Effect.mapError(storageError));
      const currentSafe = redactServerSettings(currentRaw);
      const currentEncoded = yield* encodeSettings(currentSafe).pipe(Effect.mapError(storageError));
      const matchedSentinels = new Set<string>();
      const seenSlots = new Set<string>();
      const slotsWithSentinels = new Set<string>();
      let duplicateSentinelSlot = false;
      const observeSecret =
        sentinelCount === 0
          ? undefined
          : (slotKey: string, secretValue: string) => {
              let hasSentinel = false;
              for (const sentinel of expectedSentinels!) {
                if (secretValue.includes(sentinel)) {
                  matchedSentinels.add(sentinel);
                  hasSentinel = true;
                }
              }
              if (seenSlots.has(slotKey) && (hasSentinel || slotsWithSentinels.has(slotKey))) {
                duplicateSentinelSlot = true;
              }
              seenSlots.add(slotKey);
              if (hasSentinel) slotsWithSentinels.add(slotKey);
            };
      if (scope === "serverSettings" && !path) {
        const candidate = yield* tryPatch(() => replace(currentEncoded, path, prepared));
        const decoded = yield* decodeSettings(candidate).pipe(Effect.mapError(invalid));
        if (hasDuplicateSecretVariableNames(decoded, {}, true)) {
          return yield* new VeloConfigError({
            code: "invalid",
            message: "Duplicate variable names cannot share a secret storage slot.",
          });
        }
        if (hasUnmatchedKeepMarker(currentRaw, decoded)) {
          return yield* new VeloConfigError({
            code: "invalid",
            message:
              "Cannot use { stored: true } because no credential is currently stored for this field.",
          });
        }
        const safe = redactServerSettings(decoded, observeSecret);
        const encoded = yield* encodeSettings(safe).pipe(Effect.mapError(invalid));
        if (duplicateSentinelSlot) {
          return yield* new VeloConfigError({
            code: "invalid",
            message: "Duplicate secret variable names cannot share one storage slot.",
          });
        }
        if (
          sentinelCount > 0 &&
          (matchedSentinels.size !== sentinelCount ||
            containsString(encoded, SECRET_REF_SENTINEL_PREFIX))
        ) {
          return yield* invalidSecretTarget();
        }
        return redactScopeRoot(scope, encoded);
      }
      const rawPatch = yield* tryPatch(() =>
        restoreEchoedProviderSecretRefs(
          currentRaw,
          enforcePatchSensitivity(
            buildSettingsPatch(
              scope,
              path,
              scope === "mcpServers" ? currentEncoded.mcpServers : currentEncoded,
              prepared,
              {
                ...(secretPaths ? { secretPaths } : {}),
                replaceMap,
                restoreNonSensitive: replaceMap && typeof value === "string",
              },
            ),
          ),
        ),
      );
      const decodedPatch = yield* decodeVeloSettingsPatch(rawPatch, {
        onExcessProperty: "error",
      }).pipe(Effect.mapError(invalid));
      const applied = withoutRedirectedSecrets(
        currentSafe,
        applyServerSettingsPatch(currentSafe, decodedPatch as ServerSettingsPatch),
      );
      if (decodedPatch.usageLimitSources) {
        const problem = yield* validateUsage(
          currentSafe,
          applied,
          Effect.succeed(currentRaw),
          options?.canReadFiles,
        );
        if (problem)
          return yield* new VeloConfigError({ code: "invalid", message: problem.message });
      }
      if (hasDuplicateSecretVariableNames(applied, decodedPatch as Record<string, unknown>)) {
        return yield* new VeloConfigError({
          code: "invalid",
          message: "Duplicate variable names cannot share a secret storage slot.",
        });
      }
      if (
        hasUnmatchedKeepMarker(currentRaw, applied) ||
        hasNewStrayRedactedMarkers(currentSafe, applied)
      ) {
        return yield* new VeloConfigError({
          code: "invalid",
          message:
            "Cannot use { stored: true } because no credential is currently stored for this field.",
        });
      }
      const safeApplied = redactServerSettings(applied, observeSecret);
      const encodedApplied = yield* encodeSettings(safeApplied).pipe(Effect.mapError(storageError));
      if (duplicateSentinelSlot) {
        return yield* new VeloConfigError({
          code: "invalid",
          message: "Duplicate secret variable names cannot share one storage slot.",
        });
      }
      // Every secret sentinel must land in a unique real secret slot (not dropped and not left unredacted).
      if (
        sentinelCount > 0 &&
        (matchedSentinels.size !== sentinelCount ||
          containsString(encodedApplied, SECRET_REF_SENTINEL_PREFIX))
      ) {
        return yield* invalidSecretTarget();
      }
      // Compare full before/after trees so indexed leaf writes (e.g. config.apiKeys.0, config.env.0.value) retain complete ancestor context.
      if (hasNewUnredactedSecrets(currentEncoded, encodedApplied)) {
        return yield* new VeloConfigError({
          code: "invalid",
          message:
            "This field is not backed by the secret store. Put credentials in a supported secret field or sensitive environment variable.",
        });
      }
      const normalized = scope === "mcpServers" ? encodedApplied.mcpServers : encodedApplied;
      // Redact the full root with scope context before slicing so indexed leaf paths and MCP server names keep context.
      const redactedRoot = redactScopeRoot(scope, normalized);
      return path ? (hasPath(normalized, path) ? at(redactedRoot, path) : undefined) : redactedRoot;
    });

    const computeSecretState = Effect.fn("VeloConfigService.computeSecretState")(function* (
      state: ServerSettings,
      scope: VeloConfigScope,
      configPath: string,
    ) {
      if (scope === "keybindings" || scope === "fleetProfile") {
        return { hash: "", hasSecret: false, slots: new Map() } satisfies SecretSlotState;
      }
      const taggedFields = mapSettingsSecretValues(state, (val, secretName) =>
        isSecretReference(val)
          ? ({
              [SECRET_SLOT_TAG]: `ref:${secretName}`,
              value: `${val.provider}\u0000${val.reference}`,
            } as unknown as typeof val)
          : ({ [SECRET_SLOT_TAG]: `field:${secretName}`, value: val } as unknown as typeof val),
      );
      // Tag observability credentialed URLs, provider environment secrets, and MCP server secrets in the same structural tree.
      const taggedRoot: Record<string, unknown> = {
        ...taggedFields,
        observability: Object.fromEntries(
          (["otlpTracesUrl", "otlpMetricsUrl", "otlpLogsUrl"] as const).map((key) => {
            const url = taggedFields.observability[key];
            return [
              key,
              redactConfiguredUrl(url) !== url
                ? { [SECRET_SLOT_TAG]: `observability:${key}`, value: url }
                : url,
            ];
          }),
        ),
        providerInstances: Object.fromEntries(
          Object.entries(taggedFields.providerInstances).map(([instanceId, instance]) => [
            instanceId,
            instance.environment === undefined
              ? instance
              : {
                  ...instance,
                  environment: (() => {
                    const counts = new Map<string, number>();
                    return instance.environment.map((v, index) => {
                      if (
                        !v.sensitive &&
                        !(isSecretKey(v.name) && isPlaintextCredentialValue(v.value))
                      ) {
                        return v;
                      }
                      const seen = (counts.get(v.name) ?? 0) + 1;
                      counts.set(v.name, seen);
                      const suffix = seen === 1 ? "" : `#${seen}`;
                      return {
                        ...v,
                        value: {
                          [SECRET_SLOT_TAG]: isSecretReference(v.value)
                            ? `ref:provider-env:${instanceId}:${v.name}${suffix}`
                            : `provider-env:${instanceId}:${v.name}${suffix}`,
                          [SECRET_HASH_KEY_TAG]: isSecretReference(v.value)
                            ? `ref:provider-env:${instanceId}:${index}:${v.name}`
                            : `provider-env:${instanceId}:${index}:${v.name}`,
                          value: isSecretReference(v.value)
                            ? `${v.value.provider}\u0000${v.value.reference}`
                            : v.value,
                        },
                      };
                    });
                  })(),
                },
          ]),
        ),
        mcpServers: tagMcpServerSecrets("env", taggedFields.mcpServers),
        projectSettingsOverrides: Object.fromEntries(
          Object.entries(taggedFields.projectSettingsOverrides).map(([projectId, overrides]) => [
            projectId,
            overrides.mcpServers === undefined
              ? overrides
              : {
                  ...overrides,
                  mcpServers: tagMcpServerSecrets(`project:${projectId}`, overrides.mcpServers),
                },
          ]),
        ),
      };
      const scopedRoot = scope === "mcpServers" ? taggedRoot.mcpServers : taggedRoot;
      const targetPath = secretScopePath(scope, configPath);
      const subtree = targetPath ? at(scopedRoot, targetPath) : scopedRoot;
      const slots: Array<readonly [string, string, string]> = [];
      collectTaggedSecrets(subtree, slots);
      const parts = segments(configPath);
      const filteredSlots =
        scope === "serverSettings" && parts[0] === "secretProviders"
          ? slots.filter(([slotKey, , value]) => {
              if (!slotKey.startsWith("ref:")) return false;
              if (parts.length >= 2) return value.startsWith(`${parts[1]!}\u0000`);
              return true;
            })
          : slots;
      const nonEmpty = filteredSlots.filter(([, , value]) => value.length > 0);
      if (nonEmpty.length === 0) {
        return { hash: "", hasSecret: false, slots: new Map() } satisfies SecretSlotState;
      }
      // Hash includes array positions so reordering sensitive entries conflicts earlier indexed Undos,
      // while slots map uses variable identity so non-secret edits before a kept secret stay undoable.
      const hashEntries = nonEmpty
        .map(([, hashKey, value]) => [hashKey, value] as const)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const payload = yield* encodeJson(hashEntries);
      const digest = yield* mac.sign(hmacKey, new TextEncoder().encode(payload));
      return {
        hash: Hex.encode(digest),
        hasSecret: true,
        slots: new Map(nonEmpty.map(([slotKey, , value]) => [slotKey, value] as const)),
      } satisfies SecretSlotState;
    }, Effect.mapError(storageError));

    const write = Effect.fn("VeloConfigService.backendWrite")(function* (
      scope: VeloConfigScope,
      path: string,
      value: unknown,
      options?: {
        readonly secretPaths?: ReadonlyArray<ReadonlyArray<string>>;
        readonly replaceMap?: boolean;
        readonly expectedEntry?: ExpectedEntrySnapshot;
        readonly verifyAccess?: Effect.Effect<void, VeloConfigError>;
      },
    ) {
      const leafKey = path.split(".").at(-1) ?? "";
      const prepared = prepareStoredMarkers(value, leafKey);
      if (scope === "keybindings") {
        if (options?.verifyAccess !== undefined) yield* options.verifyAccess;
        const current = yield* read(scope);
        const next = yield* tryPatch(() => replace(current, path, prepared));
        const decoded = yield* decodeKeybindings(next, {
          onExcessProperty: "error",
        }).pipe(Effect.mapError(invalid));
        yield* writeFileStringAtomically({
          filePath: config.keybindingsConfigPath,
          contents: yield* configJson(decoded),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, paths),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.mapError(storageError),
        );
        return {
          beforeSecret: EMPTY_SECRET_STATE,
          afterSecret: EMPTY_SECRET_STATE,
        } satisfies WriteSecretSnapshots;
      }
      if (scope === "fleetProfile") {
        if (options?.verifyAccess !== undefined) yield* options.verifyAccess;
        const current = yield* read(scope);
        const next = yield* tryPatch(() => replace(current, path, prepared));
        yield* profile
          .configure(
            yield* decodeProfile(
              path ? { [path.split(".")[0]!]: at(next, path.split(".")[0]!) } : next,
            ).pipe(Effect.mapError(invalid)),
          )
          .pipe(Effect.mapError(storageError));
        return {
          beforeSecret: EMPTY_SECRET_STATE,
          afterSecret: EMPTY_SECRET_STATE,
        } satisfies WriteSecretSnapshots;
      }
      const patchOptions = {
        ...options,
        restoreNonSensitive: options?.replaceMap === true && typeof value === "string",
      };
      let capturedBefore: SecretSlotState = EMPTY_SECRET_STATE;
      const preparePatch = Effect.fn("VeloConfigService.prepareAtomicPatch")(function* (
        currentRaw: ServerSettings,
      ) {
        if (options?.verifyAccess !== undefined) yield* options.verifyAccess;
        const freshSecret = yield* computeSecretState(currentRaw, scope, path);
        capturedBefore = freshSecret;
        const currentSafe = redactServerSettings(currentRaw);
        const currentEncoded = yield* encodeSettings(currentSafe).pipe(
          Effect.mapError(storageError),
        );
        const current = scope === "mcpServers" ? currentEncoded.mcpServers : currentEncoded;
        if (options?.expectedEntry !== undefined) {
          const expected = options.expectedEntry;
          const conflictMsg =
            expected.conflictMessage ??
            "Target config changed before write. Re-validate and retry.";
          const redactedFresh = redactScopeRoot(scope, current);
          const freshVal = expected.path ? at(redactedFresh, expected.path) : redactedFresh;
          const freshExists = hasPath(current, expected.path);
          if (!sameValue(freshVal, expected.value) || freshExists !== expected.exists) {
            return yield* new VeloConfigError({ code: "conflict", message: conflictMsg });
          }
          if (expected.rejectSecretPresent && freshSecret.hasSecret) {
            return yield* new VeloConfigError({ code: "conflict", message: conflictMsg });
          }
          if (
            expected.expectedSecretHash !== undefined &&
            freshSecret.hash !== expected.expectedSecretHash
          ) {
            return yield* new VeloConfigError({ code: "conflict", message: conflictMsg });
          }
        }
        const builtPatch = yield* tryPatch(() =>
          restoreEchoedProviderSecretRefs(
            currentRaw,
            enforcePatchSensitivity(
              buildSettingsPatch(scope, path, current, prepared, patchOptions),
            ),
          ),
        );
        const rawPatch =
          options?.replaceMap === true && prepared === false
            ? yield* tryPatch(() =>
                restoreNonSensitiveValueOnSensitiveUndo(scope, path, currentRaw, builtPatch),
              )
            : builtPatch;
        const validatedPatch = yield* decodeVeloSettingsPatch(rawPatch, {
          onExcessProperty: "error",
        }).pipe(Effect.mapError(invalid));
        // Re-verify all secret/redaction invariants against live settings inside the write lock so concurrent mutations cannot bypass validate().
        const applied = withoutRedirectedSecrets(
          currentSafe,
          applyServerSettingsPatch(currentSafe, validatedPatch as ServerSettingsPatch),
        );
        if (hasDuplicateSecretVariableNames(applied, validatedPatch as Record<string, unknown>)) {
          return yield* new VeloConfigError({
            code: "invalid",
            message: "Duplicate variable names cannot share a secret storage slot.",
          });
        }
        if (
          hasUnmatchedKeepMarker(currentRaw, applied) ||
          hasNewStrayRedactedMarkers(currentSafe, applied)
        ) {
          return yield* new VeloConfigError({
            code: "invalid",
            message:
              "Cannot use { stored: true } because no credential is currently stored for this field.",
          });
        }
        const safeApplied = redactServerSettings(applied);
        const encodedApplied = yield* encodeSettings(safeApplied).pipe(
          Effect.mapError(storageError),
        );
        if (hasNewUnredactedSecrets(currentEncoded, encodedApplied)) {
          return yield* new VeloConfigError({
            code: "invalid",
            message:
              "This field is not backed by the secret store. Put credentials in a supported secret field or sensitive environment variable.",
          });
        }
        const secretPaths = options?.secretPaths;
        if (secretPaths && secretPaths.length > 0) {
          const expectedSentinels = new Set<string>();
          let sentinelCandidate = prepared;
          let idx = 0;
          for (const subParts of secretPaths) {
            const sentinel = secretRefSentinel(idx++);
            expectedSentinels.add(sentinel);
            sentinelCandidate = yield* tryPatch(() =>
              subParts.length === 0
                ? sentinel
                : replaceSegments(sentinelCandidate, subParts, sentinel),
            );
          }
          const sentinelRawPatch = yield* tryPatch(() =>
            restoreEchoedProviderSecretRefs(
              currentRaw,
              enforcePatchSensitivity(
                buildSettingsPatch(scope, path, current, sentinelCandidate, patchOptions),
              ),
            ),
          );
          const sentinelDecodedPatch = yield* decodeVeloSettingsPatch(sentinelRawPatch, {
            onExcessProperty: "error",
          }).pipe(Effect.mapError(invalid));
          const sentinelApplied = withoutRedirectedSecrets(
            currentSafe,
            applyServerSettingsPatch(currentSafe, sentinelDecodedPatch as ServerSettingsPatch),
          );
          if (
            hasDuplicateSecretVariableNames(
              sentinelApplied,
              sentinelDecodedPatch as Record<string, unknown>,
            )
          ) {
            return yield* new VeloConfigError({
              code: "invalid",
              message: "Duplicate variable names cannot share a secret storage slot.",
            });
          }
          const matchedSentinels = new Set<string>();
          const safeSentinel = redactServerSettings(sentinelApplied, (_slot, secretVal) => {
            for (const sentinel of expectedSentinels) {
              if (secretVal.includes(sentinel)) matchedSentinels.add(sentinel);
            }
          });
          const encodedSentinel = yield* encodeSettings(safeSentinel).pipe(
            Effect.mapError(storageError),
          );
          if (
            matchedSentinels.size !== expectedSentinels.size ||
            containsString(encodedSentinel, SECRET_REF_SENTINEL_PREFIX)
          ) {
            return yield* invalidSecretTarget();
          }
        }
        return validatedPatch as ServerSettingsPatch;
      });
      const resolved =
        settings.updateSettingsAtomic !== undefined
          ? yield* settings
              .updateSettingsAtomic(preparePatch)
              .pipe(Effect.mapError((err) => (isVeloConfigError(err) ? err : storageError(err))))
          : yield* settings.getSettings.pipe(
              Effect.mapError(storageError),
              Effect.flatMap(preparePatch),
              Effect.flatMap((validatedPatch) =>
                settings.updateSettings(validatedPatch).pipe(Effect.mapError(storageError)),
              ),
            );
      const afterSecret = yield* computeSecretState(resolved, scope, path);
      return {
        beforeSecret: capturedBefore,
        afterSecret,
      } satisfies WriteSecretSnapshots;
    });

    const secretState = Effect.fn("VeloConfigService.backendSecretState")(function* (
      scope: VeloConfigScope,
      configPath: string,
    ) {
      if (scope === "keybindings" || scope === "fleetProfile") {
        return { hash: "", hasSecret: false, slots: new Map() } satisfies SecretSlotState;
      }
      const state = yield* settings.getSettings.pipe(Effect.mapError(storageError));
      return yield* computeSecretState(state, scope, configPath);
    });

    return ConfigBackend.of({ read, validate, write, secretState });
  }),
);
