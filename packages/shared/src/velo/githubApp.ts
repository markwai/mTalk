// oxlint-disable effecttsgo/global-date -- Pure fetch client shared across Node, Web, and React Native.
// oxlint-disable effecttsgo/global-timers -- Pure fetch client owns its AbortController timeout across runtimes.
import {
  isLegacyApiFallbackResponse,
  LEGACY_CONFIG_REPO_NAME,
  legacyApiRoute,
} from "../legacyIdentity.ts";
import * as Schema from "effect/Schema";
import {
  type AuthMcpClientAccess,
  VELO_FLEET_AUTH_EXCHANGE_ROUTE,
  type VeloConfigRepoRef,
  type VeloEndpointKind,
  type VeloFleetAuthExchangeResponse,
  type VeloPublishedEndpoint,
  type VeloPublishedEnvironment,
  type VeloRemovedEnvironment,
  type VeloUserProfileDoc,
} from "@t3tools/contracts";
import { carriesLinkCredentials } from "../hostClassification.ts";

const ENDPOINT_CONNECT_PRIORITY: Record<VeloEndpointKind, number> = {
  lan: 0,
  tailscale: 1,
  cloudflare: 2,
};

/** Orders published endpoints so clients prefer local LAN, then Tailscale, then Cloudflare HTTPS. */
export function sortPublishedEndpoints(
  endpoints: ReadonlyArray<VeloPublishedEndpoint>,
): ReadonlyArray<VeloPublishedEndpoint> {
  return [...endpoints].sort(
    (a, b) => ENDPOINT_CONNECT_PRIORITY[a.kind] - ENDPOINT_CONNECT_PRIORITY[b.kind],
  );
}

const GITHUB_API_BASE = "https://api.github.com";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_API_VERSION = "2022-11-28";

export const DEFAULT_VELO_CONFIG_REPO_NAME = "velo-config";

/** A fleet set up before the rename keeps syncing through the repository it already has. */
const isDefaultConfigRepoName = (name: string) =>
  [DEFAULT_VELO_CONFIG_REPO_NAME, LEGACY_CONFIG_REPO_NAME].includes(name.toLowerCase());

export interface GitHubDeviceCodeResponse {
  readonly deviceCode: string;
  readonly userCode: string;
  readonly verificationUri: string;
  readonly expiresIn: number;
  readonly interval: number;
}

export interface GitHubAuthTokens {
  readonly accessToken: string;
  readonly refreshToken: string | null;
  readonly expiresAtEpochMs: number | null;
  readonly refreshTokenExpiresAtEpochMs: number | null;
}

export type GitHubDevicePollResult =
  | { readonly status: "pending" }
  | { readonly status: "slow_down"; readonly interval: number }
  | { readonly status: "expired" }
  | { readonly status: "denied" }
  | { readonly status: "authorized"; readonly tokens: GitHubAuthTokens };

export interface GitHubUserSummary {
  readonly id: number;
  readonly login: string;
  readonly oauthClientId: string | null;
}

export interface GitHubFileRecord {
  readonly sha: string;
  readonly content: string;
}

export function buildCreateConfigRepoUrl(repoName: string = DEFAULT_VELO_CONFIG_REPO_NAME): string {
  const params = new URLSearchParams({
    name: repoName,
    visibility: "private",
    description: "Velo personal fleet & environment configuration",
  });
  return `https://github.com/new?${params.toString()}`;
}

export function buildGitHubAppInstallUrl(appSlug: string): string {
  return `https://github.com/apps/${encodeURIComponent(appSlug.trim())}/installations/new`;
}

function githubApiHeaders(accessToken: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${accessToken}`,
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
  };
}

function decodeBase64Utf8(encoded: string): string {
  const clean = encoded.replace(/\s+/g, "");
  if (typeof Buffer !== "undefined") {
    return Buffer.from(clean, "base64").toString("utf8");
  }
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(text, "utf8").toString("base64");
  }
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary);
}

function parseTokenPayload(data: Record<string, unknown>, nowMs: number): GitHubAuthTokens {
  const accessToken = typeof data.access_token === "string" ? data.access_token.trim() : "";
  if (!accessToken) {
    throw new Error("GitHub did not return an access_token.");
  }
  const refreshToken =
    typeof data.refresh_token === "string" && data.refresh_token.trim().length > 0
      ? data.refresh_token.trim()
      : null;
  const expiresIn = typeof data.expires_in === "number" ? data.expires_in : null;
  const refreshExpiresIn =
    typeof data.refresh_token_expires_in === "number" ? data.refresh_token_expires_in : null;
  return {
    accessToken,
    refreshToken,
    expiresAtEpochMs: expiresIn !== null ? nowMs + expiresIn * 1000 : null,
    refreshTokenExpiresAtEpochMs:
      refreshExpiresIn !== null ? nowMs + refreshExpiresIn * 1000 : null,
  };
}

export async function startGitHubDeviceFlow(
  clientId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubDeviceCodeResponse> {
  const trimmed = clientId.trim();
  if (!trimmed) {
    throw new Error("GitHub App client ID is required.");
  }
  const response = await fetchImpl(GITHUB_DEVICE_CODE_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ client_id: trimmed }).toString(),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `GitHub device flow request failed (${response.status}): ${body.slice(0, 200)}`,
    );
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data.error === "string") {
    throw new Error(
      typeof data.error_description === "string" ? data.error_description : data.error,
    );
  }
  const deviceCode = typeof data.device_code === "string" ? data.device_code : "";
  const userCode = typeof data.user_code === "string" ? data.user_code : "";
  const verificationUri =
    typeof data.verification_uri === "string"
      ? data.verification_uri
      : "https://github.com/login/device";
  if (!deviceCode || !userCode) {
    throw new Error("GitHub device flow returned an incomplete response.");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : 900,
    interval: typeof data.interval === "number" ? data.interval : 5,
  };
}

export async function pollGitHubDeviceFlow(
  input: { readonly clientId: string; readonly deviceCode: string },
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubDevicePollResult> {
  const response = await fetchImpl(GITHUB_ACCESS_TOKEN_URL, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      client_id: input.clientId.trim(),
      device_code: input.deviceCode.trim(),
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }).toString(),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`GitHub device token poll failed (${response.status}): ${body.slice(0, 200)}`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data.error === "string") {
    switch (data.error) {
      case "authorization_pending":
        return { status: "pending" };
      case "slow_down":
        return {
          status: "slow_down",
          interval: typeof data.interval === "number" ? data.interval : 10,
        };
      case "expired_token":
        return { status: "expired" };
      case "access_denied":
        return { status: "denied" };
      default:
        throw new Error(
          typeof data.error_description === "string" ? data.error_description : data.error,
        );
    }
  }
  return {
    status: "authorized",
    tokens: parseTokenPayload(data, Date.now()),
  };
}

/**
 * Refreshes a GitHub App Device Flow user token without a client secret.
 * GitHub officially waives `client_secret` for tokens created via Device Flow.
 */
export async function refreshGitHubDeviceTokens(
  input: { readonly clientId: string; readonly refreshToken: string; readonly timeoutMs?: number },
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubAuthTokens> {
  return withTimeout(input.timeoutMs ?? 15_000, async (signal) => {
    const response = await fetchImpl(GITHUB_ACCESS_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        client_id: input.clientId.trim(),
        grant_type: "refresh_token",
        refresh_token: input.refreshToken.trim(),
      }).toString(),
      signal,
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`GitHub token refresh failed (${response.status}): ${body.slice(0, 200)}`);
    }
    const data = (await response.json()) as Record<string, unknown>;
    if (typeof data.error === "string") {
      throw new Error(
        typeof data.error_description === "string" ? data.error_description : data.error,
      );
    }
    return parseTokenPayload(data, Date.now());
  });
}

export async function fetchGitHubUser(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubUserSummary> {
  const response = await fetchImpl(`${GITHUB_API_BASE}/user`, {
    headers: githubApiHeaders(accessToken),
  });
  if (!response.ok) {
    throw new Error(`GitHub user verification failed (${response.status}).`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data.id !== "number" || typeof data.login !== "string") {
    throw new Error("GitHub user response was missing id or login.");
  }
  const rawClientId = response.headers.get("x-oauth-client-id");
  const oauthClientId =
    typeof rawClientId === "string" && rawClientId.trim().length > 0 ? rawClientId.trim() : null;
  return { id: data.id, login: data.login, oauthClientId };
}

async function listInstallationPages<A extends { readonly id: number }>(
  accessToken: string,
  path: string,
  field: "installations" | "repositories",
  fetchImpl: typeof fetch,
): Promise<A[]> {
  const rows: A[] = [];
  const seen = new Set<number>();
  for (let page = 1; ; page++) {
    const url = `${GITHUB_API_BASE}/user/installations${path}?per_page=100${page === 1 ? "" : `&page=${page}`}`;
    const response = await fetchImpl(url, {
      headers: githubApiHeaders(accessToken),
      redirect: "error",
    });
    if (!response.ok) throw new Error(`Failed to list GitHub App ${field} (${response.status}).`);
    const data = (await response.json()) as { total_count?: number } & Partial<
      Record<typeof field, A[]>
    >;
    const entries = data[field];
    if (!Array.isArray(entries)) throw new Error(`Missing GitHub App ${field}.`);
    for (const entry of entries) {
      if (!Number.isSafeInteger(entry.id) || seen.has(entry.id)) {
        throw new Error(`Inconsistent GitHub App ${field}. Retry discovery.`);
      }
      seen.add(entry.id);
      rows.push(entry);
    }
    if (entries.length < 100 && !response.headers.get("link")?.includes('rel="next"')) {
      if (data.total_count !== undefined && data.total_count !== rows.length) {
        throw new Error(`Incomplete GitHub App ${field}. Retry discovery.`);
      }
      return rows;
    }
  }
}

export async function discoverInstalledConfigRepos(
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ReadonlyArray<VeloConfigRepoRef>> {
  const installations = await listInstallationPages(accessToken, "", "installations", fetchImpl);
  const repos = new Map<string, VeloConfigRepoRef>();
  for (const installation of installations) {
    const entries = await listInstallationPages<{
      id: number;
      name: string;
      full_name: string;
      html_url: string;
      private: boolean;
      owner: { login: string };
    }>(accessToken, `/${installation.id}/repositories`, "repositories", fetchImpl);
    for (const entry of entries) {
      if (entry.private === false) continue;
      const owner = entry.owner?.login?.trim();
      const repo = entry.name?.trim();
      const fullName = entry.full_name?.trim();
      if (
        entry.private !== true ||
        !owner ||
        !repo ||
        fullName !== `${owner}/${repo}` ||
        !entry.html_url ||
        (repos.has(fullName) && repos.get(fullName)?.repositoryId !== entry.id)
      ) {
        throw new Error("Inconsistent GitHub repository listing. Retry discovery.");
      }
      repos.set(fullName, {
        owner,
        repo,
        fullName,
        htmlUrl: entry.html_url,
        isPrivate: true,
        repositoryId: entry.id,
      });
    }
  }
  return [...repos.values()].sort((a, b) => {
    const aPreferred = isDefaultConfigRepoName(a.repo) ? 0 : 1;
    const bPreferred = isDefaultConfigRepoName(b.repo) ? 0 : 1;
    return aPreferred - bPreferred || a.fullName.localeCompare(b.fullName);
  });
}

export function pickConfigRepo(
  repos: ReadonlyArray<VeloConfigRepoRef>,
  previous: VeloConfigRepoRef | null,
): VeloConfigRepoRef | null {
  const eligible = repos.filter((repo) => repo.isPrivate && repo.repositoryId !== undefined);
  if (previous) {
    return (
      eligible.find(
        (repo) =>
          repo.fullName === previous.fullName &&
          (previous.repositoryId === undefined || previous.repositoryId === repo.repositoryId),
      ) ?? null
    );
  }
  const defaults = eligible.filter((repo) => isDefaultConfigRepoName(repo.repo));
  return defaults.length === 1 ? defaults[0]! : null;
}

/** Check a cached destination before using it outside a fresh installation listing. */
export async function verifyConfigRepo(
  accessToken: string,
  repo: VeloConfigRepoRef,
  fetchImpl: typeof fetch = fetch,
) {
  const response = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.repo)}`,
    { headers: githubApiHeaders(accessToken), redirect: "error" },
  );
  if (!response.ok) throw new Error(`Cannot verify the fleet repository (${response.status}).`);
  const data = (await response.json()) as { id: number; private: boolean; full_name: string };
  if (
    data.private !== true ||
    !Number.isSafeInteger(data.id) ||
    data.full_name !== repo.fullName ||
    (repo.repositoryId !== undefined && repo.repositoryId !== data.id)
  ) {
    throw new Error("The private fleet repository changed. Select a repository again.");
  }
  return { ...repo, isPrivate: true, repositoryId: data.id };
}

export async function readGitHubRepoFile(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly filePath: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<GitHubFileRecord | null> {
  const encodedPath = input.filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const response = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/${encodedPath}`,
    { headers: githubApiHeaders(input.accessToken) },
  );
  if (response.status === 404) return null;
  if (!response.ok) {
    throw new Error(`Failed to read ${input.filePath} (${response.status}).`);
  }
  const data = (await response.json()) as {
    type?: string;
    sha?: string;
    content?: string;
    encoding?: string;
  };
  if (data.type !== "file" || typeof data.sha !== "string" || typeof data.content !== "string") {
    return null;
  }
  return {
    sha: data.sha,
    content: data.encoding === "base64" ? decodeBase64Utf8(data.content) : data.content,
  };
}

export class GitHubRepoWriteError extends Schema.TaggedError<
  GitHubRepoWriteError,
  { readonly brand: unique symbol }
>()("GitHubRepoWriteError", { status: Schema.Number, message: Schema.String }) {}

const isGitHubRepoWriteError = Schema.is(GitHubRepoWriteError);

export function safeEnvironmentFileKey(environmentId: string): string {
  return environmentId.replace(/[^a-zA-Z0-9._-]/g, "_");
}

export function isEligibleAutomaticSearchHost(environment: VeloPublishedEnvironment): boolean {
  return (
    environment.autoLink === true &&
    environment.endpoints.some((endpoint) => carriesLinkCredentials(endpoint.url))
  );
}

/**
 * Deterministic D5 automatic search host pick: lowest environment ID (code-unit order) among
 * non-removed, new-build Macs with at least one credential-safe address.
 */
export function pickAutomaticSearchHost(
  environments: ReadonlyArray<VeloPublishedEnvironment>,
): VeloPublishedEnvironment | null {
  let best: VeloPublishedEnvironment | null = null;
  for (const environment of environments) {
    if (!isEligibleAutomaticSearchHost(environment)) continue;
    if (best === null || environment.environmentId < best.environmentId) {
      best = environment;
    }
  }
  return best;
}

async function withRepoWriteRetry<A>(run: (attempt: number) => Promise<A>): Promise<A> {
  const maxAttempts = 3;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      return await run(attempt);
    } catch (error) {
      if (
        attempt < maxAttempts - 1 &&
        isGitHubRepoWriteError(error) &&
        (error.status === 409 || error.status === 422)
      ) {
        continue;
      }
      throw error;
    }
  }
  throw new Error("Config repository write failed after conflict retries.");
}

export async function deleteGitHubRepoFile(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly filePath: string;
    readonly message: string;
    readonly sha: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const encodedPath = input.filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const response = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/${encodedPath}`,
    {
      method: "DELETE",
      redirect: "error",
      headers: {
        ...githubApiHeaders(input.accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: input.message,
        sha: input.sha,
      }),
    },
  );
  if (response.status === 404) return false;
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new GitHubRepoWriteError({
      status: response.status,
      message: `Failed to delete ${input.filePath} (${response.status}): ${body.slice(0, 200)}`,
    });
  }
  return true;
}

export async function writeGitHubRepoFile(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly filePath: string;
    readonly content: string;
    readonly message: string;
    readonly sha?: string | null;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const encodedPath = input.filePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const response = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/${encodedPath}`,
    {
      method: "PUT",
      redirect: "error",
      headers: {
        ...githubApiHeaders(input.accessToken),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        message: input.message,
        content: encodeBase64Utf8(input.content),
        ...(input.sha ? { sha: input.sha } : {}),
      }),
    },
  );
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new GitHubRepoWriteError({
      status: response.status,
      message: `Failed to write ${input.filePath} (${response.status}): ${body.slice(0, 200)}`,
    });
  }
  const data = (await response.json()) as { content?: { sha?: string } };
  return data.content?.sha ?? "";
}

export async function readFleetRemovals(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
  },
  fetchImpl: typeof fetch = fetch,
) {
  const response = await fetchImpl(
    `${GITHUB_API_BASE}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/removed`,
    { headers: githubApiHeaders(input.accessToken) },
  );
  if (response.status === 404) return { markers: [], complete: true };
  if (!response.ok) {
    throw new Error(`Failed to list removed directory (${response.status}).`);
  }
  const entries = (await response.json()) as ReadonlyArray<{
    type?: string;
    name?: string;
    path?: string;
  }>;
  if (!Array.isArray(entries)) throw new Error("Invalid fleet removal directory.");

  const jsonFiles = entries.filter(
    (entry) =>
      entry.type === "file" &&
      typeof entry.path === "string" &&
      typeof entry.name === "string" &&
      entry.name.endsWith(".json"),
  );

  const results = await Promise.allSettled(
    jsonFiles.map((entry) =>
      readRemovalMarkerInRepo({ ...input, filePath: entry.path! }, fetchImpl),
    ),
  );
  const markers = results.flatMap((result) =>
    result.status === "fulfilled" && result.value ? [result.value] : [],
  );
  markers.sort((a, b) => a.environmentId.localeCompare(b.environmentId));
  return {
    markers,
    complete: results.every((result) => result.status === "fulfilled" && result.value !== null),
  };
}

export async function readRemovalMarkerInRepo(
  input: Parameters<typeof readGitHubRepoFile>[0],
  fetchImpl: typeof fetch = fetch,
): Promise<VeloRemovedEnvironment | null> {
  const file = await readGitHubRepoFile(input, fetchImpl);
  if (!file) return null;
  const parsed = JSON.parse(file.content) as VeloRemovedEnvironment;
  if (
    parsed?.version !== 1 ||
    typeof parsed.environmentId !== "string" ||
    typeof parsed.removedAt !== "string" ||
    input.filePath !== `removed/${safeEnvironmentFileKey(parsed.environmentId)}.json`
  ) {
    throw new Error("Invalid fleet removal marker.");
  }
  return parsed;
}

export async function listRemovedEnvironmentsInRepo(
  input: Parameters<typeof readFleetRemovals>[0],
  fetchImpl: typeof fetch = fetch,
): Promise<ReadonlyArray<VeloRemovedEnvironment>> {
  const { markers, complete } = await readFleetRemovals(input, fetchImpl);
  if (!complete) throw new Error("Incomplete fleet removal directory.");
  return markers;
}

export async function listFleetRepoDirectory(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
  },
  fetchImpl: typeof fetch = fetch,
  knownRemovals?: ReadonlyArray<VeloRemovedEnvironment>,
): Promise<{
  readonly environments: ReadonlyArray<VeloPublishedEnvironment>;
  readonly removed: ReadonlyArray<VeloRemovedEnvironment>;
  readonly rawEnvironmentIds: ReadonlySet<string>;
}> {
  const [removed, rawResponse] = await Promise.all([
    knownRemovals ?? listRemovedEnvironmentsInRepo(input, fetchImpl),
    fetchImpl(
      `${GITHUB_API_BASE}/repos/${encodeURIComponent(input.owner)}/${encodeURIComponent(input.repo)}/contents/environments`,
      { headers: githubApiHeaders(input.accessToken) },
    ),
  ]);
  if (rawResponse.status === 404) {
    return { environments: [], removed, rawEnvironmentIds: new Set() };
  }
  if (!rawResponse.ok) {
    throw new Error(`Failed to list environments directory (${rawResponse.status}).`);
  }
  const entries = (await rawResponse.json()) as ReadonlyArray<{
    type?: string;
    name?: string;
    path?: string;
  }>;
  if (!Array.isArray(entries)) {
    return { environments: [], removed, rawEnvironmentIds: new Set() };
  }

  const jsonFiles = entries.filter(
    (entry) =>
      entry.type === "file" &&
      typeof entry.path === "string" &&
      typeof entry.name === "string" &&
      entry.name.endsWith(".json"),
  );

  const results = await Promise.all(
    jsonFiles.map(async (entry) => {
      const file = await readGitHubRepoFile(
        {
          accessToken: input.accessToken,
          owner: input.owner,
          repo: input.repo,
          filePath: entry.path!,
        },
        fetchImpl,
      );
      if (!file) return null;
      try {
        const parsed = JSON.parse(file.content) as VeloPublishedEnvironment;
        if (
          parsed &&
          parsed.version === 1 &&
          typeof parsed.environmentId === "string" &&
          typeof parsed.label === "string" &&
          Array.isArray(parsed.endpoints)
        ) {
          return parsed;
        }
        return null;
      } catch {
        return null;
      }
    }),
  );

  const valid = results.filter((item): item is VeloPublishedEnvironment => item !== null);
  const rawEnvironmentIds = new Set<string>(valid.map((item) => item.environmentId));
  const removedIds = new Set<string>(removed.map((item) => item.environmentId));
  const environments = valid
    .filter((item) => !removedIds.has(item.environmentId))
    .sort((a, b) => a.label.localeCompare(b.label));
  return { environments, removed, rawEnvironmentIds };
}

export async function listPublishedEnvironmentsInRepo(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<ReadonlyArray<VeloPublishedEnvironment>> {
  const { environments } = await listFleetRepoDirectory(input, fetchImpl);
  return environments;
}

export async function writeRemovalMarkerInRepo(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly marker: VeloRemovedEnvironment;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const filePath = `removed/${safeEnvironmentFileKey(input.marker.environmentId)}.json`;
  const content = `${JSON.stringify(input.marker, null, 2)}\n`;
  await withRepoWriteRetry(async () => {
    const existing = await readGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath,
      },
      fetchImpl,
    );
    await writeGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath,
        content,
        message: `chore(velo): mark ${input.marker.label ?? input.marker.environmentId} removed from fleet`,
        sha: existing?.sha ?? null,
      },
      fetchImpl,
    );
  });
}

export async function deletePublishedEnvironmentInRepo(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly environmentId: string;
    readonly label?: string | null;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const filePath = `environments/${safeEnvironmentFileKey(input.environmentId)}.json`;
  return withRepoWriteRetry(async () => {
    const existing = await readGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath,
      },
      fetchImpl,
    );
    if (!existing) return false;
    return deleteGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath,
        message: `chore(velo): remove ${input.label ?? input.environmentId} from fleet`,
        sha: existing.sha,
      },
      fetchImpl,
    );
  });
}

/**
 * Removes an environment from the fleet config repo: writes the removal marker FIRST so it takes
 * precedence over any resurrected file, then deletes `environments/<id>.json`.
 */
export async function removeEnvironmentFromRepo(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly marker: VeloRemovedEnvironment;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  await writeRemovalMarkerInRepo(input, fetchImpl);
  await deletePublishedEnvironmentInRepo(
    {
      accessToken: input.accessToken,
      owner: input.owner,
      repo: input.repo,
      environmentId: input.marker.environmentId,
      ...(input.marker.label !== undefined ? { label: input.marker.label } : {}),
    },
    fetchImpl,
  );
}

export async function clearRemovalMarkerInRepo(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly environmentId: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const filePath = `removed/${safeEnvironmentFileKey(input.environmentId)}.json`;
  return withRepoWriteRetry(async () => {
    const existing = await readGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath,
      },
      fetchImpl,
    );
    if (!existing) return false;
    return deleteGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath,
        message: `chore(velo): rejoin ${input.environmentId} to fleet`,
        sha: existing.sha,
      },
      fetchImpl,
    );
  });
}

export async function upsertProfileAndEnvironmentInRepo(
  input: {
    readonly accessToken: string;
    readonly owner: string;
    readonly repo: string;
    readonly profileDoc: VeloUserProfileDoc;
    readonly environmentDoc: VeloPublishedEnvironment;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  let changed = false;
  // Ensure profile.json exists or stays up to date without noisy commits when unchanged.
  await withRepoWriteRetry(async () => {
    const existingProfile = await readGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath: "profile.json",
      },
      fetchImpl,
    );
    const nextProfileJson = `${JSON.stringify(input.profileDoc, null, 2)}\n`;
    let shouldWriteProfile = existingProfile === null;
    if (existingProfile !== null) {
      try {
        const prev = JSON.parse(existingProfile.content) as Partial<VeloUserProfileDoc>;
        shouldWriteProfile =
          prev.ownerGithubId !== input.profileDoc.ownerGithubId ||
          prev.ownerLogin !== input.profileDoc.ownerLogin ||
          prev.baseDomain !== input.profileDoc.baseDomain;
      } catch {
        shouldWriteProfile = true;
      }
    }
    if (shouldWriteProfile) {
      changed = true;
      await writeGitHubRepoFile(
        {
          accessToken: input.accessToken,
          owner: input.owner,
          repo: input.repo,
          filePath: "profile.json",
          content: nextProfileJson,
          message: "chore(velo): update user profile metadata",
          sha: existingProfile?.sha ?? null,
        },
        fetchImpl,
      );
    }
  });

  const envFilePath = `environments/${safeEnvironmentFileKey(input.environmentDoc.environmentId)}.json`;
  await withRepoWriteRetry(async () => {
    const existingEnv = await readGitHubRepoFile(
      {
        accessToken: input.accessToken,
        owner: input.owner,
        repo: input.repo,
        filePath: envFilePath,
      },
      fetchImpl,
    );
    const nextEnvJson = `${JSON.stringify(input.environmentDoc, null, 2)}\n`;
    let shouldWriteEnv = existingEnv === null;
    if (existingEnv !== null) {
      try {
        const prev = JSON.parse(existingEnv.content) as Partial<VeloPublishedEnvironment>;
        const prevComparable = JSON.stringify({
          label: prev.label,
          platform: prev.platform,
          endpoints: prev.endpoints,
          autoLink: prev.autoLink === true,
        });
        const nextComparable = JSON.stringify({
          label: input.environmentDoc.label,
          platform: input.environmentDoc.platform,
          endpoints: input.environmentDoc.endpoints,
          autoLink: input.environmentDoc.autoLink === true,
        });
        shouldWriteEnv = prevComparable !== nextComparable;
      } catch {
        shouldWriteEnv = true;
      }
    }
    if (shouldWriteEnv) {
      changed = true;
      await writeGitHubRepoFile(
        {
          accessToken: input.accessToken,
          owner: input.owner,
          repo: input.repo,
          filePath: envFilePath,
          content: nextEnvJson,
          message: `chore(velo): update endpoints for ${input.environmentDoc.label}`,
          sha: existingEnv?.sha ?? null,
        },
        fetchImpl,
      );
    }
  });
  return changed;
}

const ENVIRONMENT_DESCRIPTOR_ROUTE = "/.well-known/t3/environment";

/** A refused fleet sign-in, with the HTTP status and error code the endpoint answered. */
export class FleetExchangeError extends Schema.TaggedError<FleetExchangeError>()(
  "FleetExchangeError",
  {
    message: Schema.String,
    status: Schema.NullOr(Schema.Number),
    code: Schema.NullOr(Schema.String),
  },
) {}

/** A redirect can carry a credential to another host, so credential requests never follow one. */
export const isRedirectResponse = (response: Response) =>
  response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

const withTimeout = async <A>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<A>,
): Promise<A> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * Which environment answers at `baseUrl`, from its public descriptor. Sending a credential only
 * after this matches keeps a stale or reassigned address from receiving it.
 */
export async function probeEnvironmentIdentity(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 10_000,
): Promise<string> {
  const url = new URL(ENVIRONMENT_DESCRIPTOR_ROUTE, baseUrl).toString();
  return withTimeout(timeoutMs, async (signal) => {
    const response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal,
    });
    if (isRedirectResponse(response)) {
      throw new FleetExchangeError({
        message: `${new URL(baseUrl).origin} redirected its environment descriptor.`,
        status: response.status,
        code: "redirect",
      });
    }
    if (!response.ok) {
      throw new FleetExchangeError({
        message: `${new URL(baseUrl).origin} did not answer as a Velo environment (HTTP ${response.status}).`,
        status: response.status,
        code: "not_an_environment",
      });
    }
    const body = (await response.json().catch(() => null)) as { environmentId?: unknown } | null;
    if (typeof body?.environmentId !== "string" || body.environmentId.length === 0) {
      throw new FleetExchangeError({
        message: `${new URL(baseUrl).origin} did not answer as a Velo environment.`,
        status: response.status,
        code: "not_an_environment",
      });
    }
    return body.environmentId;
  });
}

export async function exchangeGitHubTokenForRemotePairing(
  input: {
    readonly targetBaseUrl: string;
    readonly githubAccessToken: string;
    readonly clientLabel?: string;
    readonly purpose?: "client" | "peer-link" | "feed";
    readonly access?: AuthMcpClientAccess;
    /** When set, the GitHub token is sent only after the endpoint answers as this environment. */
    readonly expectedEnvironmentId?: string;
    readonly timeoutMs?: number;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<VeloFleetAuthExchangeResponse> {
  if (!carriesLinkCredentials(input.targetBaseUrl)) {
    throw new FleetExchangeError({
      message: "Use HTTPS, Tailscale or loopback for fleet sign-in.",
      status: null,
      code: "unsafe_transport",
    });
  }
  const timeoutMs = input.timeoutMs ?? 10_000;
  if (input.expectedEnvironmentId !== undefined) {
    const answeredAs = await probeEnvironmentIdentity(input.targetBaseUrl, fetchImpl, timeoutMs);
    if (answeredAs !== input.expectedEnvironmentId) {
      throw new FleetExchangeError({
        message: `${new URL(input.targetBaseUrl).origin} answered as ${answeredAs}, not the expected environment.`,
        status: null,
        code: "identity_mismatch",
      });
    }
  }
  const sendExchange = (route: string, signal: AbortSignal) =>
    fetchImpl(new URL(route, input.targetBaseUrl).toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        githubAccessToken: input.githubAccessToken,
        ...(input.clientLabel ? { clientLabel: input.clientLabel } : {}),
        ...(input.purpose ? { purpose: input.purpose } : {}),
        ...(input.access ? { access: input.access } : {}),
      }),
      redirect: "manual",
      signal,
    });
  return withTimeout(timeoutMs, async (signal) => {
    let response = await sendExchange(VELO_FLEET_AUTH_EXCHANGE_ROUTE, signal);
    if (isLegacyApiFallbackResponse(response, "POST")) {
      const legacyRoute = legacyApiRoute(VELO_FLEET_AUTH_EXCHANGE_ROUTE);
      if (legacyRoute !== VELO_FLEET_AUTH_EXCHANGE_ROUTE) {
        await response.body?.cancel().catch(() => {});
        response = await sendExchange(legacyRoute, signal);
      }
    }
    if (isRedirectResponse(response)) {
      throw new FleetExchangeError({
        message: "Remote environment redirected the GitHub sign-in; it was not followed.",
        status: response.status,
        code: "redirect",
      });
    }
    if (!response.ok) {
      let detail = `${response.status}`;
      let code: string | null = null;
      try {
        const errBody = (await response.json()) as { error?: string; message?: string };
        detail = errBody.message ?? errBody.error ?? detail;
        code = errBody.error ?? null;
      } catch {}
      throw new FleetExchangeError({
        message: `Remote environment refused GitHub sign-in: ${detail}`,
        status: response.status,
        code: code,
      });
    }
    const payload = (await response.json()) as VeloFleetAuthExchangeResponse;
    if (!payload.pairingCode || !payload.environmentId) {
      throw new Error("Remote environment returned an invalid pairing exchange payload.");
    }
    if (
      input.expectedEnvironmentId !== undefined &&
      payload.environmentId !== input.expectedEnvironmentId
    ) {
      throw new FleetExchangeError({
        message: "Fleet exchange identity changed.",
        status: response.status,
        code: "identity_mismatch",
      });
    }
    return payload;
  });
}
