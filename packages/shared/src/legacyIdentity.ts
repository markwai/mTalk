/**
 * Names from when this product was called mTalk. Installs, links and peers from before the rename
 * still use them, so code that reads them keeps accepting them; nothing new is created under them.
 * This is the one source file that may spell the former name (`scripts/velo/brand.ts` skips it).
 */
export const LEGACY_HOME_DIRNAME = ".mtalk";
export const LEGACY_ENV_PREFIX = "MTALK_";
export const LEGACY_HOME_ENV = "MTALK_HOME";
export const LEGACY_CLI_NAME = "mtalk";
export const LEGACY_URL_SCHEME = "mtalk";
export const LEGACY_LAUNCHD_LABEL = "com.markwai.mtalk.service";
/** Older builds name their peer-link sessions with this prefix; see `isLinkClientName`. */
export const LEGACY_LINK_CLIENT_NAME_PREFIX = "mTalk · ";
export const LEGACY_CLI_SHIM_MARKER = "Written by mTalk: runs the desktop app's bundled mtalk CLI.";
export const LEGACY_ATTACH_SESSION_LABEL = "mTalk Local Desktop (service attach)";
/** The default clone folder and the scratch folders an older build created. */
/** The private GitHub repository a fleet set up before the rename syncs through. */
export const LEGACY_CONFIG_REPO_NAME = "mtalk-config";
export const LEGACY_CLONE_ROOT = "~/mTalk";
export const LEGACY_SCRATCH_DIRNAME = "mTalk";
export const LEGACY_LINUX_DATA_DIRNAME = "mtalk";
export const LEGACY_MAC_SCRATCH_DIRNAME = "mTalk Scratch";
/** Electron profile folders, in the order an older build preferred them. */
export const LEGACY_USER_DATA_DIRNAMES = ["mtalk"] as const;
export const LEGACY_DEV_USER_DATA_DIRNAMES = ["mTalk (Dev)", "mtalk-dev"] as const;
export const LEGACY_V1_PROFILE_DIRNAME = "mTalk (Alpha)";
/** Former on-disk state filenames, secret names, and mobile storage keys kept readable for existing installs. */
export const LEGACY_APP_DB_FILENAME = "mtalk-app.sqlite";
export const LEGACY_PROFILE_FILENAME = "mtalk-profile.json";
export const LEGACY_UPDATE_LOG_FILENAME = "mtalk-update.log";
export const LEGACY_FLEET_SETTINGS_FILENAME = "mtalk-fleet-settings.json";
export const LEGACY_TUNNEL_CONFIG_FILENAME = "mtalk-tunnel.json";
export const LEGACY_GITHUB_AUTH_SECRET_NAME = "mtalk-github-auth";
export const LEGACY_TUNNEL_TOKEN_SECRET_NAME = "mtalk-cloudflare-tunnel-token";
export const LEGACY_APP_JOURNAL_SALT_SECRET_NAME = "mtalk-app-journal-salt";
export const LEGACY_MOBILE_GITHUB_TOKENS_KEY = "mtalk.github.tokens.v1";
export const LEGACY_MOBILE_GITHUB_PROFILE_KEY = "mtalk.github.profile.v1";
/** Former `settings.json` keys migrated transparently to `velo*` on read. */
export const LEGACY_SERVER_SETTINGS_KEYS = {
  veloHubRoutingPaused: "mtalkHubRoutingPaused",
  veloHubRoutingLocalPolicy: "mtalkHubRoutingLocalPolicy",
  veloUsageOwnAgySignIn: "mtalkUsageOwnAgySignIn",
  veloReviewGateRepository: "mtalkReviewGateRepository",
} as const;
/** Former TaggedError `_tag` values for renamed Velo RPC errors. */
export const LEGACY_RPC_ERROR_TAGS = {
  VeloConfigError: "MtalkConfigError",
  VeloRemoteError: "MtalkRemoteError",
} as const;
const toLegacyErrorTag = new Map<string, string>(Object.entries(LEGACY_RPC_ERROR_TAGS));
const toCurrentErrorTag = new Map<string, string>(
  Object.entries(LEGACY_RPC_ERROR_TAGS).map(([current, legacy]) => [legacy, current]),
);
const legacyToCurrentSettingsKey = new Map<string, string>(
  Object.entries(LEGACY_SERVER_SETTINGS_KEYS).map(([current, legacy]) => [legacy, current]),
);
/** Former WebSocket RPC method prefix and HTTP API prefix accepted for mixed-fleet compatibility. */
export const LEGACY_WS_METHOD_PREFIX = "mtalk.";
export const LEGACY_API_ROUTE_PREFIX = "/api/mtalk/";
/** Former WS method name for a `velo.*` method, used for mixed-fleet compatibility. */
export const legacyWsMethodName = (veloMethod: string): string =>
  veloMethod.startsWith("velo.")
    ? `${LEGACY_WS_METHOD_PREFIX}${veloMethod.slice("velo.".length)}`
    : veloMethod;
/** Former HTTP API route for a `/api/velo/*` route, used for server aliases and peer fallback. */
export function legacyApiRoute(veloRoute: `/${string}`): `/${string}`;
export function legacyApiRoute(veloRoute: string): string;
export function legacyApiRoute(veloRoute: string): string {
  return veloRoute.startsWith("/api/velo/")
    ? `${LEGACY_API_ROUTE_PREFIX}${veloRoute.slice("/api/velo/".length)}`
    : veloRoute;
}
/**
 * Whether an HTTP response to a `/api/velo/*` peer/CLI request indicates an older server that only
 * knows `/api/mtalk/*`: either 404 (POST routes) or a 2xx non-JSON SPA `index.html` catch-all (GET).
 */
export function isLegacyApiFallbackResponse(
  response: {
    readonly status: number;
    readonly ok: boolean;
    readonly headers: { get(name: string): string | null };
  },
  method: "GET" | "POST",
): boolean {
  if (response.status === 404) return true;
  if (method !== "GET" || !response.ok) return false;
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  return !contentType.includes("json");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Rewrites encoded `Velo*Error` ↔ `Mtalk*Error` tags inside an Effect RPC `Exit.Failure` envelope
 * so mixed-version clients and servers decode aliased RPC errors without defecting.
 */
export function rewriteRpcExitErrorTags<T>(exit: T, direction: "to-legacy" | "to-current"): T {
  if (!isPlainRecord(exit) || exit._tag !== "Failure" || !Array.isArray(exit.cause)) return exit;
  const map = direction === "to-legacy" ? toLegacyErrorTag : toCurrentErrorTag;
  let changed = false;
  const nextCause = exit.cause.map((reason: unknown) => {
    if (!isPlainRecord(reason) || reason._tag !== "Fail" || !isPlainRecord(reason.error)) {
      return reason;
    }
    const mapped = typeof reason.error._tag === "string" ? map.get(reason.error._tag) : undefined;
    if (mapped === undefined) return reason;
    changed = true;
    return { ...reason, error: { ...reason.error, _tag: mapped } };
  });
  return changed ? ({ ...exit, cause: nextCause } as T) : exit;
}

/**
 * Normalizes legacy `mtalk*` settings keys onto their canonical `velo*` keys (dropping legacy
 * keys). Shared across persisted `settings.json` reads, settings patches, and old-server wire reads.
 */
export function migrateLegacyVeloSettingsKeys<T>(record: T): T {
  if (!isPlainRecord(record)) return record;
  let next: Record<string, unknown> | undefined;
  for (const [currentKey, legacyKey] of Object.entries(LEGACY_SERVER_SETTINGS_KEYS)) {
    if (!Object.hasOwn(record, legacyKey)) continue;
    next ??= { ...record };
    if (next[currentKey] === undefined) {
      next[currentKey] = next[legacyKey];
    }
    delete next[legacyKey];
  }
  return (next ?? record) as T;
}

/** Rewrites canonical `velo*` settings keys in a patch (or `server.updateSettings` payload) to legacy `mtalk*` keys for an older server. */
export function toLegacyServerSettingsPatch<T>(input: T): T {
  if (!isPlainRecord(input)) return input;
  if (isPlainRecord(input.patch)) {
    const nextPatch = toLegacyServerSettingsPatch(input.patch);
    return nextPatch === input.patch ? input : ({ ...input, patch: nextPatch } as T);
  }
  let next: Record<string, unknown> | undefined;
  for (const [currentKey, legacyKey] of Object.entries(LEGACY_SERVER_SETTINGS_KEYS)) {
    if (!Object.hasOwn(input, currentKey)) continue;
    next ??= { ...input };
    if (next[legacyKey] === undefined) {
      next[legacyKey] = next[currentKey];
    }
    delete next[currentKey];
  }
  return (next ?? input) as T;
}

/** Projects canonical `velo*` settings keys onto legacy `mtalk*` wire keys for older clients. */
function projectLegacyServerSettingsRecord(record: unknown): unknown {
  if (!isPlainRecord(record)) return record;
  let next: Record<string, unknown> | undefined;
  for (const [currentKey, legacyKey] of Object.entries(LEGACY_SERVER_SETTINGS_KEYS)) {
    if (!Object.hasOwn(record, currentKey)) continue;
    next ??= { ...record };
    if (next[legacyKey] === undefined) {
      next[legacyKey] = next[currentKey];
    }
  }
  return next ?? record;
}

function rewriteSettingsResetKeys(reset: unknown, direction: "to-legacy" | "to-current"): unknown {
  if (!Array.isArray(reset)) return reset;
  if (direction === "to-legacy") {
    const extras: Array<string> = [];
    for (const key of reset) {
      if (typeof key === "string" && Object.hasOwn(LEGACY_SERVER_SETTINGS_KEYS, key)) {
        const legacy = LEGACY_SERVER_SETTINGS_KEYS[key as keyof typeof LEGACY_SERVER_SETTINGS_KEYS];
        if (!reset.includes(legacy)) extras.push(legacy);
      }
    }
    return extras.length > 0 ? [...reset, ...extras] : reset;
  }
  let changed = false;
  const next = reset.map((key) => {
    const current = typeof key === "string" ? legacyToCurrentSettingsKey.get(key) : undefined;
    if (current === undefined) return key;
    changed = true;
    return current;
  });
  return changed ? next : reset;
}

/**
 * Projects or normalizes the four renamed settings keys inside wire `ServerConfig`,
 * `ServerConfigStreamEvent`, and `ServerSettingsUpdateResult` payloads.
 */
export function rewriteServerConfigWireSettings(
  value: unknown,
  direction: "to-legacy" | "to-current",
): unknown {
  if (!isPlainRecord(value)) return value;
  const transformRecord =
    direction === "to-legacy" ? projectLegacyServerSettingsRecord : migrateLegacyVeloSettingsKeys;
  // Sparse settings update envelope (`server.updateSettings`).
  if (value._tag === "SparseServerSettings" && isPlainRecord(value.settings)) {
    const nextSettings = transformRecord(value.settings);
    return nextSettings === value.settings ? value : { ...value, settings: nextSettings };
  }
  // ServerConfigStreamEvent variants.
  if (
    (value.type === "snapshot" || value.type === "compactSnapshot") &&
    isPlainRecord(value.config)
  ) {
    const nextConfig = rewriteServerConfigWireSettings(value.config, direction);
    return nextConfig === value.config ? value : { ...value, config: nextConfig };
  }
  if (value.type === "settingsUpdated" && isPlainRecord(value.payload)) {
    const payload = value.payload;
    const key = isPlainRecord(payload.sparseSettings)
      ? "sparseSettings"
      : isPlainRecord(payload.settings)
        ? "settings"
        : null;
    if (key === null) return value;
    const nextSettings = transformRecord(payload[key]);
    return nextSettings === payload[key]
      ? value
      : { ...value, payload: { ...payload, [key]: nextSettings } };
  }
  if (value.type === "settingsPatched" && isPlainRecord(value.payload)) {
    const patch = value.payload;
    const nextSet = isPlainRecord(patch.set) ? transformRecord(patch.set) : patch.set;
    const nextReset = rewriteSettingsResetKeys(patch.reset, direction);
    if (nextSet === patch.set && nextReset === patch.reset) return value;
    return {
      ...value,
      payload: { ...patch, set: nextSet, reset: nextReset },
    };
  }
  // Direct `ServerConfig` / `CompactServerConfig` (`server.getConfig` or unwrapped snapshot config).
  if (isPlainRecord(value.sparseSettings)) {
    const nextSettings = transformRecord(value.sparseSettings);
    return nextSettings === value.sparseSettings
      ? value
      : { ...value, sparseSettings: nextSettings };
  }
  if (isPlainRecord(value.settings)) {
    const nextSettings = transformRecord(value.settings);
    return nextSettings === value.settings ? value : { ...value, settings: nextSettings };
  }
  // Full `ServerSettings` object (`server.updateSettings` non-sparse reply).
  return transformRecord(value);
}

/** Normalizes a leading legacy `mtalk*` settings path (with optional `.subpath`) to its `velo*` key. */
export function normalizeLegacyServerSettingsPath(configPath: string): string {
  const dot = configPath.indexOf(".");
  const head = dot === -1 ? configPath : configPath.slice(0, dot);
  const current = legacyToCurrentSettingsKey.get(head);
  if (current === undefined) return configPath;
  return dot === -1 ? current : `${current}${configPath.slice(dot)}`;
}
/**
 * Agent tools renamed from `mtalk_*`, by current name. A peer on an older build knows only the
 * former names, so every build since answers to both and forwards the former one.
 */
export const LEGACY_MCP_TOOL_NAMES = {
  velo_config_read: "mtalk_config_read",
  velo_config_schema: "mtalk_config_schema",
  velo_config_update: "mtalk_config_update",
  velo_config_changes: "mtalk_config_changes",
  velo_docs_search: "mtalk_docs_search",
  velo_fleet_search: "mtalk_fleet_search",
  velo_fleet_repos: "mtalk_fleet_repos",
  velo_fleet_ensure_repo: "mtalk_fleet_ensure_repo",
} as const;
const legacyMcpToolNames = new Map<string, string>(Object.entries(LEGACY_MCP_TOOL_NAMES));
const currentMcpToolNames = new Map<string, string>(
  Object.entries(LEGACY_MCP_TOOL_NAMES).map(([current, legacy]) => [legacy, current]),
);
/** The name a peer on any build accepts for a tool. */
export const legacyMcpToolName = (name: string): string => legacyMcpToolNames.get(name) ?? name;
/** The current name of a tool saved or called under its former name. */
export const currentMcpToolName = (name: string): string => currentMcpToolNames.get(name) ?? name;
