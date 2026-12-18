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
/** Former WebSocket RPC method prefix and HTTP API prefix accepted for mixed-fleet compatibility. */
export const LEGACY_WS_METHOD_PREFIX = "mtalk.";
export const LEGACY_API_ROUTE_PREFIX = "/api/mtalk/";
/** Former WS method name for a `velo.*` method, used by the server alias layer for older clients. */
export const legacyWsMethodName = (veloMethod: string): string =>
  veloMethod.startsWith("velo.")
    ? `${LEGACY_WS_METHOD_PREFIX}${veloMethod.slice("velo.".length)}`
    : veloMethod;
/** Former HTTP API route for a `/api/velo/*` route, used for server aliases and peer 404 fallback. */
export function legacyApiRoute(veloRoute: `/${string}`): `/${string}`;
export function legacyApiRoute(veloRoute: string): string;
export function legacyApiRoute(veloRoute: string): string {
  return veloRoute.startsWith("/api/velo/")
    ? `${LEGACY_API_ROUTE_PREFIX}${veloRoute.slice("/api/velo/".length)}`
    : veloRoute;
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
