import {
  MtalkConfigError,
  SecretRef,
  isSecretReference,
  type MtalkConfigScope,
  type MtalkSafetyTier,
} from "@t3tools/contracts";

export const SECRET_REF_PATTERN = /^secret-ref:[0-9a-f]{32}$/;
export const SECRET_REF_SENTINEL_PREFIX = "__mtalk_secret_ref_sentinel_9f3c2a1b_";
export const secretRefSentinel = (index: number) => `${SECRET_REF_SENTINEL_PREFIX}${index}__`;

// Agent-native: every schema-valid config write applies immediately with 30-day undo.
export function classify(
  _scope: MtalkConfigScope,
  _path: string,
  _value: unknown,
): MtalkSafetyTier {
  return "tier1";
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function isStoredState(value: unknown): value is { readonly stored: boolean } {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  return keys.length === 1 && keys[0] === "stored" && typeof obj.stored === "boolean";
}

export function isStoredMarker(value: unknown): value is { readonly stored: true } {
  return isStoredState(value) && value.stored === true;
}

export function parseSecretRefInput(
  value: unknown,
): { readonly ref: SecretRef; readonly prefix: string; readonly wrapped: boolean } | undefined {
  if (typeof value === "string" && SECRET_REF_PATTERN.test(value)) {
    return { ref: SecretRef.make(value), prefix: "", wrapped: false };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (
    keys.length === 0 ||
    !keys.includes("secretRef") ||
    !keys.every((k) => k === "secretRef" || k === "prefix")
  ) {
    return undefined;
  }
  if (typeof obj.secretRef !== "string" || !SECRET_REF_PATTERN.test(obj.secretRef)) {
    throw new MtalkConfigError({
      code: "invalid",
      message: "That secretRef is not valid.",
    });
  }
  if (obj.prefix !== undefined && typeof obj.prefix !== "string") {
    throw new MtalkConfigError({
      code: "invalid",
      message: "secretRef prefix must be a string.",
    });
  }
  return {
    ref: SecretRef.make(obj.secretRef),
    prefix: obj.prefix ?? "",
    wrapped: true,
  };
}

export function collectSecretRefs(value: unknown): ReadonlyArray<SecretRef> {
  const refs: SecretRef[] = [];
  const seen = new Set<string>();
  const walk = (node: unknown): void => {
    const parsed = parseSecretRefInput(node);
    if (parsed !== undefined) {
      if (seen.has(parsed.ref)) {
        throw new MtalkConfigError({
          code: "invalid",
          message: "Each secretRef is single-use and cannot appear more than once in one update.",
        });
      }
      seen.add(parsed.ref);
      refs.push(parsed.ref);
      return;
    }
    if (Array.isArray(node)) {
      for (const entry of node) walk(entry);
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const entry of Object.values(node as Record<string, unknown>)) walk(entry);
    }
  };
  walk(value);
  return refs;
}

export function resolveSecretRefsInValue(
  value: unknown,
  resolved: ReadonlyMap<SecretRef, string>,
  parentKey = "",
): unknown {
  const parsed = parseSecretRefInput(value);
  if (parsed !== undefined) {
    const secret = resolved.get(parsed.ref);
    if (secret === undefined) {
      throw new MtalkConfigError({
        code: "invalid",
        message: "That secretRef was already used or does not exist.",
      });
    }
    const text = parsed.prefix + secret;
    // Allow shorthand `oauth: { clientId, clientSecret: { secretRef } }` matching t3_mcp_server_update.
    if (parentKey === "clientSecret") return { value: text, sensitive: true };
    return text;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => resolveSecretRefsInValue(entry, resolved));
  }
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const valueIsSecretRef =
      Object.hasOwn(obj, "value") && parseSecretRefInput(obj.value) !== undefined;
    const isVariableLike =
      valueIsSecretRef &&
      (typeof obj.name === "string" ||
        Object.hasOwn(obj, "sensitive") ||
        parentKey === "clientSecret");
    const next: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(obj)) {
      if (isVariableLike && (name === "valueRedacted" || name === "secret")) continue;
      next[name] = resolveSecretRefsInValue(entry, resolved, name);
    }
    if (isVariableLike) next.sensitive = true;
    return next;
  }
  return value;
}

export function collectSecretRefPaths(value: unknown): ReadonlyArray<ReadonlyArray<string>> {
  const paths: Array<ReadonlyArray<string>> = [];
  const visit = (node: unknown, path: ReadonlyArray<string>): void => {
    const parsed = parseSecretRefInput(node);
    if (parsed !== undefined) {
      paths.push(path);
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        visit(node[i], [...path, String(i)]);
      }
      return;
    }
    if (node !== null && typeof node === "object") {
      for (const [key, entry] of Object.entries(node as Record<string, unknown>)) {
        visit(entry, [...path, key]);
      }
    }
  };
  visit(value, []);
  return paths;
}

const ENV_PLACEHOLDER_PATTERN = /^\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}$/;

export const NON_SECRET_ID_MAP_KEYS: ReadonlySet<string> = new Set([
  "usageModelAliases",
  "usagePriceOverrides",
  "projectAutoPullOverrides",
  "projectAgentBrowserAccessOverrides",
  "projectScriptOverrides",
  "offeredSourceControlProviders",
]);

export const ENTRY_SCOPED_ROOT_KEYS: ReadonlySet<string> = new Set([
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
  "providerInstances",
  "sourceControlHosts",
  "easDeviceHosts",
  "simlockDeviceHosts",
]);

const nonSecretTokenKey =
  /(?:per[-_]?million[-_]?tokens|max[-_]?tokens|token[-_]?(?:count|limit|budget|rate|cost|price|endpoint|url|uri)|authorization[-_]?(?:endpoint|url|uri)|auth[-_]?(?:method|mode|type|url|uri|endpoint)|^oauth$)/i;
const secretKey =
  /(?:secret|token|password|credential|api[-_]?key|management[-_]?key|authorization|x[-_]?auth|proxy[-_]?auth|auth[-_]?(?:key|token|header|secret|value)|^auth$|private[-_]?key|passphrase|bearer|cookie)/i;
export const isSecretKey = (name: string) => secretKey.test(name) && !nonSecretTokenKey.test(name);

export function containsStoredMarker(value: unknown): boolean {
  if (isStoredMarker(value) || isSecretReference(value) || value === "••••••") return true;
  if (Array.isArray(value)) return value.some(containsStoredMarker);
  if (value !== null && typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some(containsStoredMarker);
  }
  return false;
}

export function redact(
  value: unknown,
  key = "",
  skipKeyCheck = false,
  inheritSecret = false,
  usageSource = false,
): unknown {
  if (isStoredState(value)) {
    return { stored: value.stored };
  }
  if (isSecretReference(value) || value === "••••••") {
    return { stored: true };
  }
  if (typeof value === "string" && SECRET_REF_PATTERN.test(value)) {
    return { stored: true };
  }
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const keys = Object.keys(value as Record<string, unknown>);
    if (
      keys.length > 0 &&
      keys.includes("secretRef") &&
      keys.every((k) => k === "secretRef" || k === "prefix")
    ) {
      return { stored: true };
    }
  }
  const secretLeaf = inheritSecret || (!skipKeyCheck && isSecretKey(key));
  // Never redact env placeholders like `${TOKEN}`; only redact primitive secret values by key/inherited context.
  if (
    secretLeaf &&
    value !== null &&
    value !== "" &&
    typeof value !== "object" &&
    !(typeof value === "string" && ENV_PLACEHOLDER_PATTERN.test(value))
  ) {
    return { stored: true };
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redact(entry, "", false, secretLeaf));
  }
  if (value !== null && typeof value === "object") {
    const obj = record(value);
    const childSkipKey = ENTRY_SCOPED_ROOT_KEYS.has(key) || NON_SECRET_ID_MAP_KEYS.has(key);
    const childInherit =
      secretLeaf &&
      !ENTRY_SCOPED_ROOT_KEYS.has(key) &&
      !NON_SECRET_ID_MAP_KEYS.has(key) &&
      key !== "clientSecret";
    return Object.fromEntries(
      Object.entries(obj).map(([name, entry]) => {
        if (
          name === "value" &&
          (obj.sensitive === true ||
            obj.valueRedacted === true ||
            key === "clientSecret" ||
            (typeof obj.name === "string" && isSecretKey(obj.name)))
        ) {
          if (
            !obj.sensitive &&
            !obj.valueRedacted &&
            typeof entry === "string" &&
            (entry === "" || ENV_PLACEHOLDER_PATTERN.test(entry))
          ) {
            return [name, entry];
          }
          return [
            name,
            isStoredState(entry)
              ? { stored: entry.stored }
              : { stored: entry !== "" || obj.valueRedacted === true },
          ];
        }
        return [
          name,
          redact(
            entry,
            name,
            childSkipKey || (usageSource && name === "managementKeyFile"),
            childInherit,
            key === "usageLimitSources",
          ),
        ];
      }),
    );
  }
  return value;
}

export function redactScopeRoot(scope: MtalkConfigScope, value: unknown): unknown {
  return redact(value, scope === "mcpServers" ? "mcpServers" : "");
}

export function redactPathValue(
  value: unknown,
  configPath: string,
  scope?: MtalkConfigScope,
): unknown {
  const parts = configPath === "" ? [] : configPath.split(".");
  if (parts.length === 0)
    return scope === "mcpServers" ? redact(value, "mcpServers") : redact(value);
  let skipKey = scope === "mcpServers";
  let inheritSecret = false;
  for (const seg of parts.slice(0, -1)) {
    const secretLeaf: boolean = inheritSecret || (!skipKey && isSecretKey(seg));
    const isMapContainer = ENTRY_SCOPED_ROOT_KEYS.has(seg) || NON_SECRET_ID_MAP_KEYS.has(seg);
    inheritSecret = secretLeaf && !isMapContainer && seg !== "clientSecret";
    skipKey = isMapContainer;
  }
  const leafKey = parts.at(-1) ?? "";
  const usage = scope === "serverSettings" && parts[0] === "usageLimitSources";
  return redact(
    value,
    leafKey,
    skipKey || (usage && parts.length === 3 && leafKey === "managementKeyFile"),
    inheritSecret,
    usage && parts.length === 2,
  );
}

/**
 * Splits a CLI secret subpath into object/array segments while preserving backslash-escaped dots
 * (`tokens.github\.com`) and dotted host keys directly under `sourceControlHosts.*.tokens`.
 */
export function parseSubpathSegments(
  subpath: string,
  targetPath = "",
  scope?: MtalkConfigScope,
): string[] {
  if (subpath === "" || subpath === ".") return [];
  const raw: string[] = [];
  let buf = "";
  for (let i = 0; i < subpath.length; i += 1) {
    const ch = subpath[i]!;
    if (ch === "\\" && i + 1 < subpath.length && subpath[i + 1] === ".") {
      buf += ".";
      i += 1;
      continue;
    }
    if (ch === ".") {
      raw.push(buf);
      buf = "";
      continue;
    }
    buf += ch;
  }
  raw.push(buf);
  const isSourceControlTarget =
    (scope === undefined || scope === "serverSettings") &&
    (targetPath === "sourceControlHosts" || targetPath.startsWith("sourceControlHosts."));
  const targetTail = targetPath ? targetPath.split(".").at(-1) : "";
  let out: string[];
  if (isSourceControlTarget && targetTail === "tokens" && raw.length > 1) {
    out = [raw.join(".")];
  } else if (isSourceControlTarget) {
    const tokensIdx = raw.indexOf("tokens");
    if (tokensIdx !== -1 && tokensIdx < raw.length - 2) {
      out = [...raw.slice(0, tokensIdx + 1), raw.slice(tokensIdx + 1).join(".")];
    } else {
      out = raw;
    }
  } else {
    out = raw;
  }
  if (out.some((key) => !key || ["__proto__", "prototype", "constructor"].includes(key))) {
    throw new MtalkConfigError({
      code: "invalid",
      message: "Use a config path without prototype keys.",
    });
  }
  return out;
}

const arrayIndex = (key: string): number | undefined =>
  /^(?:0|[1-9]\d*)$/.test(key) ? Number(key) : undefined;

export function segments(path: string): string[] {
  const keys = path === "" ? [] : path.split(".");
  if (keys.some((key) => !key || ["__proto__", "prototype", "constructor"].includes(key))) {
    throw new MtalkConfigError({
      code: "invalid",
      message: "Use a dotted config path without prototype keys.",
    });
  }
  return keys;
}

export function atSegments(value: unknown, keys: ReadonlyArray<string>): unknown {
  return (
    keys.reduce<unknown>((current, key) => {
      if (Array.isArray(current)) {
        const index = arrayIndex(key);
        return index === undefined ? undefined : current[index];
      }
      return record(current)[key];
    }, value) ?? null
  );
}

export function at(value: unknown, path: string): unknown {
  return atSegments(value, segments(path));
}

export function hasPath(value: unknown, path: string): boolean {
  const keys = segments(path);
  let current = value;
  for (const key of keys) {
    if (Array.isArray(current)) {
      const index = arrayIndex(key);
      if (index === undefined || index >= current.length) return false;
      current = current[index];
      continue;
    }
    if (!Object.hasOwn(record(current), key)) return false;
    current = record(current)[key];
  }
  return true;
}

export function replaceSegments(
  value: unknown,
  keys: ReadonlyArray<string>,
  next: unknown,
): unknown {
  if (!keys.length) return next;
  const [key, ...rest] = keys;
  if (!key || ["__proto__", "prototype", "constructor"].includes(key)) {
    throw new MtalkConfigError({
      code: "invalid",
      message: "Use a config path without prototype keys.",
    });
  }
  if (Array.isArray(value)) {
    const index = arrayIndex(key);
    if (index === undefined) {
      throw new MtalkConfigError({
        code: "invalid",
        message: `Expected a numeric array index for "${key}".`,
      });
    }
    const copy = [...value];
    if (!rest.length && next === undefined) copy.splice(index, 1);
    else copy[index] = replaceSegments(copy[index], rest, next);
    return copy;
  }
  const result = { ...record(value) };
  if (!rest.length && next === undefined) delete result[key];
  else result[key] = replaceSegments(result[key], rest, next);
  return result;
}

export function replace(value: unknown, path: string, next: unknown): unknown {
  return replaceSegments(value, segments(path), next);
}
