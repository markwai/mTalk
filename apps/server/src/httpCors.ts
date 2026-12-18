import { LEGACY_URL_SCHEME } from "@t3tools/shared/legacyIdentity";
import { URL_SCHEME } from "@t3tools/shared/productIdentity";
import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = ["etag"] as const;

// The desktop window still loads from the former scheme (see ElectronProtocol); the current one
// is accepted too so a later build can move without breaking against this server.
export const DESKTOP_RENDERER_ORIGINS = [
  `${LEGACY_URL_SCHEME}://app`,
  `${LEGACY_URL_SCHEME}-dev://app`,
  `${URL_SCHEME}://app`,
  `${URL_SCHEME}-dev://app`,
] as const;

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
