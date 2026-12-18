// oxlint-disable effecttsgo/global-fetch -- This boundary intentionally uses fetch outside the Effect runtime.
// oxlint-disable effecttsgo/global-fetch-in-effect -- This boundary intentionally uses fetch at a cross-runtime adapter boundary.
import { LEGACY_UPDATE_LOG_FILENAME } from "@t3tools/shared/legacyIdentity";
import {
  configuredProductHome,
  defaultProductHome,
  POSIX_CONFIGURED_HOME,
  productEnv,
} from "@t3tools/shared/productHome";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Spawning detached macOS app-bundle swap helper and tar extraction.
import * as NodeChildProcess from "node:child_process";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- SHA-256 verification of downloaded GitHub Release archive.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Reading bundled build info and staging update archive.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path joins for update staging.
import * as NodePath from "node:path";

import {
  VeloOverlayManifest,
  VeloRemoteError,
  type VeloBuildInfo,
  type VeloUpdateApplyInput,
  type VeloUpdateApplyResult,
  type VeloUpdateCheckResult,
  type VeloUpdateLogResult,
  type VeloUpdateTier,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  computeShellBuildId,
  isLaunchdServiceManagedHome,
  isOverlaySupervisorAliveSync,
  VELO_OVERLAY_BUILD_INFO_ENV,
  VELO_OVERLAY_SUPERVISED_ENV,
  overlayBaseGenerationId,
  overlayFailedPath,
  overlayStatusPath,
  overlayTrialPath,
  readJsonFile,
  readJsonFileSync,
  type VeloOverlayFailedRecord,
  type VeloOverlayGenerationMeta,
  type VeloOverlayStatus,
} from "@t3tools/shared/velo/overlay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { ServerConfig } from "../../config.ts";
import { countActiveAgentTurns, probeActiveAgentTurnsFromFile } from "../overlay/activeWork.ts";
import { stageOverlayFromTarball } from "../overlay/extract.ts";

const VELO_BUILD_INFO_FILENAME = "mtalk-build-info.json";
const DEFAULT_MTALK_RELEASE_REPO = "markwai/mTalk";
const MAC_APP_PATH = "/Applications/Velo.app";
const METADATA_FETCH_TIMEOUT_MS = 30_000;
const ARCHIVE_FETCH_TIMEOUT_MS = 10 * 60_000;
const IN_FLIGHT_RESET_TIMEOUT_MS = 2 * 60_000;
const MAX_SWAP_LOG_BYTES = 128 * 1024;
const TRIMMED_SWAP_LOG_BYTES = 64 * 1024;
const MAX_TAIL_READ_BYTES = 64 * 1024;
const MAX_READ_LOG_LINES = 150;
const MAX_READ_LOG_BYTES = 16 * 1024;
const NO_DESKTOP_SESSION_MESSAGE =
  "This shell can't see the Mac's desktop session (for example over SSH), so it can't tell whether Velo is open. Run it on the Mac itself, or quit Velo there and rerun with VELO_ALLOW_NO_DESKTOP_SESSION=1.";

export interface BundledMtalkBuildInfo extends VeloBuildInfo {
  readonly githubClientId: string | null;
}

interface RawBuildInfoFile {
  readonly releaseTag?: unknown;
  readonly commit?: unknown;
  readonly builtAt?: unknown;
  readonly releaseRepo?: unknown;
  readonly arch?: unknown;
  readonly githubClientId?: unknown;
  readonly shellCompatHash?: unknown;
  readonly nativeRuntimeHash?: unknown;
  readonly shellBuildId?: unknown;
  readonly appCodeBuildId?: unknown;
}

const decodeOverlayManifest = Schema.decodeUnknownOption(VeloOverlayManifest);
const VELO_RELEASE_MANIFEST_FILENAME = "velo-release-manifest.json";
/**
 * The release asset this build installs. Builds from before the bundle identifier changed look for
 * a `-darwin-` asset, so they see no update here rather than installing an app macOS treats as a
 * different one; `scripts/velo/migrate-to-velo.sh` moves those Macs across.
 */
export const macArchiveName = (arch: string) => `Velo-macos-${arch}.tar.gz`;
const OVERLAY_WAIT_TIMEOUT_MS = 35 * 60 * 1000;
const OVERLAY_WAIT_POLL_MS = 250;

function readActiveOverlayMetaFromEnv(): VeloOverlayGenerationMeta | null {
  const metaPath = process.env[VELO_OVERLAY_BUILD_INFO_ENV]?.trim();
  if (!metaPath) return null;
  const meta = readJsonFileSync<VeloOverlayGenerationMeta>(metaPath);
  if (!meta || meta.schemaVersion !== 1) return null;
  return meta;
}

function defaultVeloBaseDir(): string {
  return configuredProductHome(process.env) || defaultProductHome();
}

function isOverlaySupportedForBuild(input: {
  readonly platform: string;
  readonly canSelfUpdate: boolean;
  readonly shellBuildId: string | null;
  readonly shellCompatHash: string | null;
  readonly nativeRuntimeHash: string | null;
  readonly baseDir: string;
  readonly requireSupervised: boolean;
}): boolean {
  if (input.platform !== "darwin" || !input.canSelfUpdate) return false;
  if (!input.shellBuildId || !input.shellCompatHash || !input.nativeRuntimeHash) return false;
  if (isLaunchdServiceManagedHome(input.baseDir)) return false;
  if (input.requireSupervised) {
    return process.env[VELO_OVERLAY_SUPERVISED_ENV] === "1";
  }
  return true;
}

function normalizeArch(rawArch: string): string {
  if (rawArch === "arm64" || rawArch === "aarch64") return "arm64";
  if (rawArch === "x64" || rawArch === "x86_64") return "x64";
  return rawArch;
}

function canSelfUpdateMacApp(platform: string): boolean {
  if (platform !== "darwin") return false;
  try {
    if (!NodeFS.existsSync(MAC_APP_PATH)) return false;
    NodeFS.accessSync("/Applications", NodeFS.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function readAboutBuildInfo() {
  const overlayMeta = readActiveOverlayMetaFromEnv();
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const packagedResources = import.meta.url.match(
    /^(file:\/\/.*\.app\/Contents\/Resources)\//,
  )?.[1];
  const path = resourcesPath?.trim()
    ? NodePath.join(resourcesPath, VELO_BUILD_INFO_FILENAME)
    : packagedResources
      ? decodeURIComponent(new URL(`${packagedResources}/${VELO_BUILD_INFO_FILENAME}`).pathname)
      : null;
  let raw: RawBuildInfoFile | null = null;
  if (path) {
    try {
      raw = JSON.parse(NodeFS.readFileSync(path, "utf8")) as RawBuildInfoFile;
    } catch {
      // About identifies only this running bundle, never an installed fallback.
    }
  }
  const str = (value: unknown) =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  if (overlayMeta) {
    return {
      commit: overlayMeta.commit,
      builtAt: overlayMeta.builtAt,
      releaseTag: overlayMeta.releaseTag,
      appCodeBuildId: overlayMeta.appCodeBuildId,
      overlayActive: true,
    };
  }
  const releaseTag = str(raw?.releaseTag);
  const appCodeBuildId = str(raw?.appCodeBuildId);
  return {
    commit: str(raw?.commit),
    builtAt: str(raw?.builtAt),
    ...(releaseTag ? { releaseTag } : {}),
    ...(appCodeBuildId ? { appCodeBuildId } : {}),
  };
}

export function resolveBundledClientDir(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const resourcesDir =
    typeof resourcesPath === "string" && resourcesPath.trim()
      ? resourcesPath.trim()
      : NodePath.join(MAC_APP_PATH, "Contents", "Resources");
  return NodePath.join(resourcesDir, "app.asar", "apps", "server", "dist", "client");
}

export function readBundledBuildInfo(
  baseDirOverride?: string,
  options?: { readonly requireSupervised?: boolean },
): BundledMtalkBuildInfo {
  const platform = HostProcess.Platform.defaultValue();
  const arch = normalizeArch(HostProcess.Architecture.defaultValue());
  const candidates: Array<string> = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    candidates.push(NodePath.join(resourcesPath, VELO_BUILD_INFO_FILENAME));
  }
  if (platform === "darwin") {
    candidates.push(NodePath.join(MAC_APP_PATH, "Contents", "Resources", VELO_BUILD_INFO_FILENAME));
  }

  let raw: RawBuildInfoFile | null = null;
  for (const candidate of candidates) {
    try {
      if (!NodeFS.existsSync(candidate)) continue;
      raw = JSON.parse(NodeFS.readFileSync(candidate, "utf8")) as RawBuildInfoFile;
      break;
    } catch {
      // Ignore unreadable candidate and continue fallback chain.
    }
  }

  const str = (value: unknown): string | null =>
    typeof value === "string" && value.trim().length > 0 ? value.trim() : null;

  const releaseRepo = DEFAULT_MTALK_RELEASE_REPO;
  const githubClientId = productEnv(process.env, "GITHUB_CLIENT_ID") || str(raw?.githubClientId);

  const shellReleaseTag = str(raw?.releaseTag);
  const shellCommit = str(raw?.commit);
  const shellBuiltAt = str(raw?.builtAt);
  const shellCompatHash = str(raw?.shellCompatHash);
  const nativeRuntimeHash = str(raw?.nativeRuntimeHash);
  const shellBuildId = computeShellBuildId({
    commit: shellCommit,
    builtAt: shellBuiltAt,
    shellCompatHash,
    nativeRuntimeHash,
    shellBuildId: str(raw?.shellBuildId),
  });
  const shellAppCodeBuildId = str(raw?.appCodeBuildId);

  const overlayMeta = readActiveOverlayMetaFromEnv();
  const effectiveReleaseTag = overlayMeta?.releaseTag ?? shellReleaseTag;
  const effectiveCommit = overlayMeta?.commit ?? shellCommit;
  const effectiveBuiltAt = overlayMeta?.builtAt ?? shellBuiltAt;
  const effectiveAppCodeBuildId = overlayMeta?.appCodeBuildId ?? shellAppCodeBuildId;
  const canSelfUpdate = canSelfUpdateMacApp(platform);
  const baseDir = baseDirOverride ?? defaultVeloBaseDir();
  const overlaySupported = isOverlaySupportedForBuild({
    platform,
    canSelfUpdate,
    shellBuildId,
    shellCompatHash,
    nativeRuntimeHash,
    baseDir,
    requireSupervised: options?.requireSupervised ?? false,
  });

  return {
    releaseTag: effectiveReleaseTag,
    commit: effectiveCommit,
    builtAt: effectiveBuiltAt,
    releaseRepo,
    arch: str(raw?.arch) ? normalizeArch(str(raw?.arch)!) : arch,
    platform,
    canSelfUpdate,
    shellCompatHash,
    nativeRuntimeHash,
    shellBuildId,
    appCodeBuildId: effectiveAppCodeBuildId,
    overlayActive: overlayMeta !== null,
    overlaySupported,
    components: {
      shell: {
        releaseTag: shellReleaseTag,
        commit: shellCommit,
        builtAt: shellBuiltAt,
        buildId: shellBuildId,
      },
      appCode: {
        releaseTag: effectiveReleaseTag,
        commit: effectiveCommit,
        builtAt: effectiveBuiltAt,
        buildId: effectiveAppCodeBuildId,
      },
    },
    githubClientId,
  };
}

interface GitHubReleaseAsset {
  readonly name?: string;
  readonly browser_download_url?: string;
}

interface GitHubReleaseResponse {
  readonly tag_name?: string;
  readonly name?: string;
  readonly body?: string;
  readonly published_at?: string;
  readonly html_url?: string;
  readonly assets?: ReadonlyArray<GitHubReleaseAsset>;
}

export function parseSha256Sums(content: string, filename: string): string | null {
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(trimmed);
    if (match?.[1] && match[2]?.trim() === filename) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

function combineFetchSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function isTimeoutError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "TimeoutError";
}

async function fetchGitHubRelease(
  releaseRepo: string,
  tag?: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<GitHubReleaseResponse> {
  const endpoint = tag
    ? `https://api.github.com/repos/${releaseRepo}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${releaseRepo}/releases/latest`;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Velo-Updater",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: combineFetchSignal(METADATA_FETCH_TIMEOUT_MS, signal),
    });
  } catch (cause) {
    if (isTimeoutError(cause)) {
      throw new Error(`Checking GitHub Releases on ${releaseRepo} timed out.`, { cause });
    }
    throw cause;
  }
  if (response.status === 404) {
    throw new Error(
      tag
        ? `Release "${tag}" was not found on ${releaseRepo}.`
        : `No GitHub Releases found on ${releaseRepo} yet.`,
    );
  }
  if (!response.ok) {
    throw new Error(`GitHub Releases check failed (${response.status}).`);
  }
  return (await response.json()) as GitHubReleaseResponse;
}

export const FLEET_RELEASE_TAG = /^fleet-\d{8}-\d{6}$/;

function parseFleetTagTimestamp(tag: string): number | null {
  const match = /^fleet-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(tag);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match;
  return Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`);
}

export function isReleaseOlderThanBuild(input: {
  readonly current: Pick<VeloBuildInfo, "releaseTag" | "builtAt">;
  readonly targetTag: string;
  readonly targetPublishedAt?: string | null | undefined;
  readonly currentPublishedAt?: string | null | undefined;
}): boolean {
  const currentTag = input.current.releaseTag;
  if (currentTag && FLEET_RELEASE_TAG.test(currentTag) && FLEET_RELEASE_TAG.test(input.targetTag)) {
    return input.targetTag < currentTag;
  }
  // Local builds were never published; their build stamp stands in for a release date.
  const currentDate =
    !currentTag || currentTag.startsWith("local-")
      ? input.current.builtAt
      : input.currentPublishedAt;
  if (!currentDate) return false;
  const currentMs = Date.parse(currentDate);
  if (!Number.isFinite(currentMs)) return false;
  const parsedPublishedAt = input.targetPublishedAt
    ? Date.parse(input.targetPublishedAt)
    : Number.NaN;
  const targetMs = Number.isFinite(parsedPublishedAt)
    ? parsedPublishedAt
    : parseFleetTagTimestamp(input.targetTag);
  return targetMs !== null && Number.isFinite(targetMs) && targetMs < currentMs;
}

export function planVeloUpdateTier(input: {
  readonly current: Pick<
    VeloBuildInfo,
    | "arch"
    | "platform"
    | "shellBuildId"
    | "shellCompatHash"
    | "nativeRuntimeHash"
    | "overlaySupported"
  >;
  readonly updateAvailable: boolean;
  readonly manifest: VeloOverlayManifest | null;
  readonly hasAppCodeAsset: boolean;
  readonly forceFullShell?: boolean;
}): VeloUpdateTier {
  if (!input.updateAvailable) return "none";
  if (
    input.forceFullShell ||
    !input.current.overlaySupported ||
    !input.current.shellBuildId ||
    !input.current.shellCompatHash ||
    !input.current.nativeRuntimeHash ||
    !input.manifest ||
    !input.hasAppCodeAsset
  ) {
    return "full-shell";
  }
  if (
    input.manifest.platform === "darwin" &&
    input.manifest.arch === input.current.arch &&
    input.manifest.shellCompatHash === input.current.shellCompatHash &&
    input.manifest.nativeRuntimeHash === input.current.nativeRuntimeHash
  ) {
    return "app-code";
  }
  return "full-shell";
}

interface FetchedReleaseManifest {
  readonly manifest: VeloOverlayManifest;
  readonly sha256: string;
}

async function fetchReleaseManifest(
  release: GitHubReleaseResponse,
  signal?: AbortSignal,
): Promise<FetchedReleaseManifest | null> {
  const manifestAsset = (release.assets ?? []).find(
    (asset) => asset.name === VELO_RELEASE_MANIFEST_FILENAME,
  );
  const url = manifestAsset?.browser_download_url?.trim();
  if (!url) return null;
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "Velo-Updater" },
      redirect: "follow",
      signal: combineFetchSignal(METADATA_FETCH_TIMEOUT_MS, signal),
    });
    if (!response.ok) return null;
    const rawBuffer = Buffer.from(await response.arrayBuffer());
    const sha256 = NodeCrypto.createHash("sha256").update(rawBuffer).digest("hex").toLowerCase();
    const json: unknown = JSON.parse(rawBuffer.toString("utf8"));
    const decoded = decodeOverlayManifest(json);
    return Option.isSome(decoded) ? { manifest: decoded.value, sha256 } : null;
  } catch {
    return null;
  }
}

function buildUpdateCheckResult(
  current: BundledMtalkBuildInfo,
  release: GitHubReleaseResponse,
  checkedAt: string,
  extra?: {
    readonly manifest?: VeloOverlayManifest | null;
    readonly activeTurnCount?: number;
  },
): VeloUpdateCheckResult {
  const archiveName = macArchiveName(current.arch);
  const assets = release.assets ?? [];
  const archiveAsset = assets.find((a) => a.name === archiveName);
  const checksumsAsset = assets.find((a) => a.name === "SHA256SUMS");
  const latestTag = release.tag_name?.trim() || null;
  const latestPublishedAt = release.published_at?.trim() || null;
  const assetUrl = archiveAsset?.browser_download_url?.trim() || null;
  const checksumsUrl = checksumsAsset?.browser_download_url?.trim() || null;
  const updateAvailable = Boolean(
    latestTag &&
    assetUrl &&
    checksumsUrl &&
    latestTag !== current.releaseTag &&
    !isReleaseOlderThanBuild({
      current,
      targetTag: latestTag,
      targetPublishedAt: latestPublishedAt,
    }),
  );
  const manifest = extra?.manifest ?? null;
  const hasAppCodeAsset = Boolean(
    manifest && assets.some((a) => a.name === manifest.appCode.assetName && a.browser_download_url),
  );
  const plannedTier = planVeloUpdateTier({
    current,
    updateAvailable,
    manifest,
    hasAppCodeAsset,
  });
  return {
    current: {
      releaseTag: current.releaseTag,
      commit: current.commit,
      builtAt: current.builtAt,
      releaseRepo: current.releaseRepo,
      arch: current.arch,
      platform: current.platform,
      canSelfUpdate: current.canSelfUpdate,
      ...(current.shellCompatHash !== undefined
        ? { shellCompatHash: current.shellCompatHash }
        : {}),
      ...(current.nativeRuntimeHash !== undefined
        ? { nativeRuntimeHash: current.nativeRuntimeHash }
        : {}),
      ...(current.shellBuildId !== undefined ? { shellBuildId: current.shellBuildId } : {}),
      ...(current.appCodeBuildId !== undefined ? { appCodeBuildId: current.appCodeBuildId } : {}),
      ...(current.overlayActive !== undefined ? { overlayActive: current.overlayActive } : {}),
      ...(current.overlaySupported !== undefined
        ? { overlaySupported: current.overlaySupported }
        : {}),
      ...(current.components !== undefined ? { components: current.components } : {}),
    },
    latestTag,
    latestTitle: release.name?.trim() || latestTag,
    latestPublishedAt,
    latestNotes: release.body?.trim() || null,
    releaseUrl: release.html_url?.trim() || null,
    assetUrl,
    checksumsUrl,
    updateAvailable,
    checkedAt,
    plannedTier,
    ...(extra?.activeTurnCount !== undefined ? { activeTurnCount: extra.activeTurnCount } : {}),
    ...(current.overlaySupported !== undefined
      ? { overlaySupported: current.overlaySupported }
      : {}),
  };
}

export const VELO_UPDATE_LOG_FILENAME = "velo-update.log";

export function defaultSwapLogPath(logsDir?: string): string {
  if (logsDir) return NodePath.join(logsDir, VELO_UPDATE_LOG_FILENAME);
  const baseDir = configuredProductHome(process.env) || defaultProductHome();
  return NodePath.join(baseDir, "userdata", "logs", VELO_UPDATE_LOG_FILENAME);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactHomePath(value: string, homeDir: string = NodeOS.homedir()): string {
  const normalized = homeDir.replace(/\/+$/, "");
  if (!normalized) return value;
  const pattern = new RegExp(`${escapeRegExp(normalized)}(?=$|[/\\s"':])`, "g");
  return value.replace(pattern, "~");
}

export function prepareSwapLogPath(logPath: string): string {
  try {
    NodeFS.mkdirSync(NodePath.dirname(logPath), { recursive: true });
    if (NodeFS.existsSync(logPath)) {
      const stat = NodeFS.statSync(logPath);
      if (stat.size > MAX_SWAP_LOG_BYTES) {
        const raw = NodeFS.readFileSync(logPath, "utf8");
        const buf = Buffer.from(raw, "utf8");
        let sliced = buf
          .subarray(Math.max(0, buf.length - TRIMMED_SWAP_LOG_BYTES))
          .toString("utf8");
        const firstNewline = sliced.indexOf("\n");
        if (firstNewline >= 0) sliced = sliced.slice(firstNewline + 1);
        NodeFS.writeFileSync(logPath, sliced, "utf8");
      }
    }
    return logPath;
  } catch {
    return NodePath.join(NodeOS.tmpdir(), VELO_UPDATE_LOG_FILENAME);
  }
}

function sliceUtf8Tail(buf: Buffer, maxBytes: number): string {
  if (buf.length <= maxBytes) return buf.toString("utf8");
  let start = buf.length - maxBytes;
  // Advance past UTF-8 continuation bytes (10xxxxxx) so slicing never splits a multi-byte character.
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString("utf8");
}

function readTailText(
  logPath: string,
  size: number,
): { readonly text: string; readonly clipped: boolean } {
  if (typeof size === "number" && size > MAX_TAIL_READ_BYTES) {
    const fd = NodeFS.openSync(logPath, "r");
    try {
      const buf = Buffer.alloc(MAX_TAIL_READ_BYTES);
      const bytesRead = NodeFS.readSync(
        fd,
        buf,
        0,
        MAX_TAIL_READ_BYTES,
        size - MAX_TAIL_READ_BYTES,
      );
      let text = sliceUtf8Tail(buf.subarray(0, bytesRead), MAX_TAIL_READ_BYTES);
      const firstNewline = text.indexOf("\n");
      if (firstNewline >= 0 && firstNewline < text.length - 1) {
        text = text.slice(firstNewline + 1);
      }
      return { text, clipped: true };
    } finally {
      NodeFS.closeSync(fd);
    }
  }
  return { text: NodeFS.readFileSync(logPath, "utf8"), clipped: false };
}

export function readSwapLogSnapshot(logPath: string, current: VeloBuildInfo): VeloUpdateLogResult {
  let effectivePath = logPath;
  if (NodePath.basename(logPath) === VELO_UPDATE_LOG_FILENAME && !NodeFS.existsSync(logPath)) {
    const legacyPath = NodePath.join(NodePath.dirname(logPath), LEGACY_UPDATE_LOG_FILENAME);
    if (NodeFS.existsSync(legacyPath)) effectivePath = legacyPath;
  }
  const redactedPath = redactHomePath(effectivePath);
  try {
    const stat = NodeFS.statSync(effectivePath);
    const tail = readTailText(effectivePath, stat.size);
    const redacted = redactHomePath(tail.text).trimEnd();
    const lines = redacted ? redacted.split("\n") : [];
    let truncated = tail.clipped;
    let selected = lines;
    if (selected.length > MAX_READ_LOG_LINES) {
      selected = selected.slice(-MAX_READ_LOG_LINES);
      truncated = true;
    }
    let content = selected.join("\n");
    if (Buffer.byteLength(content, "utf8") > MAX_READ_LOG_BYTES) {
      truncated = true;
      const kept: Array<string> = [];
      let bytes = 0;
      for (let idx = selected.length - 1; idx >= 0; idx -= 1) {
        const line = selected[idx]!;
        const nextBytes = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
        if (bytes + nextBytes > MAX_READ_LOG_BYTES) {
          if (kept.length === 0) {
            kept.push(sliceUtf8Tail(Buffer.from(line, "utf8"), MAX_READ_LOG_BYTES));
          }
          break;
        }
        kept.push(line);
        bytes += nextBytes;
      }
      content = kept.reverse().join("\n");
    }
    return {
      current,
      logPath: redactedPath,
      exists: true,
      truncated,
      content,
      updatedAt: stat.mtime.toISOString(),
    };
  } catch {
    return {
      current,
      logPath: redactedPath,
      exists: false,
      truncated: false,
      content: "",
      updatedAt: null,
    };
  }
}

function checkMacDesktopSession(signal?: AbortSignal): Promise<boolean> {
  if (productEnv(process.env, "ALLOW_NO_DESKTOP_SESSION") === "1") return Promise.resolve(true);
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "lsappinfo",
      ["info", "-only", "pid", "-app", "com.apple.dock"],
      { encoding: "utf8", timeout: 5_000, signal },
      (error, stdout) => {
        if (error) {
          resolve(false);
          return;
        }
        resolve(/\bpid\s*=\s*([1-9][0-9]*)/.test(stdout));
      },
    );
  });
}

function readLogTail(path: string): string {
  try {
    return NodeFS.readFileSync(path, "utf8").trimEnd().split("\n").slice(-8).join("\n");
  } catch {
    return "(no log)";
  }
}

/**
 * Shared word for word by both Mac install scripts (a test checks). Callers set SOURCE_APP,
 * APP_PATH, REOPEN and UPDATE_TMP_DIR first, so an exported variable can't pick what it deletes,
 * and define `velo_configured_home` (POSIX_CONFIGURED_HOME).
 * Shell `${` is written `$\{`, since a template literal can't hold it.
 */
export const APP_SWAP_SCRIPT =
  String.raw`# --- Velo app swap (from VeloUpdateService.ts APP_SWAP_SCRIPT; keep identical) ---
WAS_RUNNING=0
INSTALLED=0
SWAP_STARTED=0
DESKTOP_VISIBLE=1
STAGE_DIR=""
STAGED_APP=""
OLD_APP=""
GUI_PID=""
LOCK_DIR=""
LOCK_OWNED=0
KEEP_STAGE_DIR=0
STALE_QUIT_FAILED=0
UNVERIFIED_PID_SEEN=0
UNVERIFIED_PIDS=""
STDIO_REDIRECTED=0
EXPECTED_LABEL=""
mtalk_redirect_broken_stdio() {
  [ "$STDIO_REDIRECTED" -eq 0 ] || return 0
  base_dir=$(velo_configured_home)
  if [ -z "$base_dir" ]; then
    # An install from before the rename keeps its data folder.
    base_dir="$HOME/.velo"
    if [ -e "$HOME/.mtalk" ] && [ ! -d "$HOME/.velo/userdata" ]; then base_dir="$HOME/.mtalk"; fi
  fi
  log_dir="$base_dir/userdata/logs"
  if mkdir -p "$log_dir" 2>/dev/null; then
    fallback_log="$log_dir/velo-update.log"
  else
    fallback_log="/tmp/velo-update.log"
  fi
  if exec </dev/null >>"$fallback_log" 2>&1; then
    STDIO_REDIRECTED=1
  else
    exec </dev/null >/dev/null 2>&1 || true
    STDIO_REDIRECTED=1
  fi
}
mtalk_log() {
  log_line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  # Isolate printf in a subshell so a closed-PTY write failure never poisons the parent shell's stdio buffer.
  if ! (printf '%s\n' "$log_line" 2>/dev/null); then
    mtalk_redirect_broken_stdio
    (printf '%s\n' "$log_line" 2>/dev/null) || true
  fi
}
mtalk_err() {
  log_line="[$(date '+%Y-%m-%d %H:%M:%S')] $*"
  if ! (printf '%s\n' "$log_line" >&2 2>/dev/null); then
    mtalk_redirect_broken_stdio
    (printf '%s\n' "$log_line" >&2 2>/dev/null) || true
  fi
}
mtalk_gui_pid() {
  lsappinfo info -only pid -app "$1" 2>/dev/null | sed -n 's/.*pid[[:space:]]*=[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1
}
mtalk_refresh_ls() {
  if command -v lsregister >/dev/null 2>&1; then
    lsregister -f "$1" >/dev/null 2>&1 || true
  elif [ -x /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister ]; then
    /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$1" >/dev/null 2>&1 || true
  fi
}
mtalk_inode() {
  if [ "$(uname -s)" = Darwin ]; then
    stat -f '%i' "$1" 2>/dev/null || true
  else
    stat -c '%i' "$1" 2>/dev/null || true
  fi
}
mtalk_expected_label() {
  app_ino="$(mtalk_inode "$1")"
  exec_ino="$(mtalk_inode "$1/Contents/MacOS/Velo")"
  if [ -n "$app_ino" ] && [ -n "$exec_ino" ]; then
    printf 'application.com.markwai.velo.%s.%s' "$app_ino" "$exec_ino"
  fi
}
mtalk_launchctl_apps() {
  # Match production com.markwai.velo.<app_ino>.<exec_ino>[.<open -n uuid>] (never com.markwai.velo.dev.*)
  # and normalize away the optional open -n 8-4-4-4-12 UUID suffix without relying on awk interval regexes.
  launchctl list 2>/dev/null | awk '$1 ~ /^[1-9][0-9]*$/ && $3 ~ /^application\.com\.markwai\.velo\.[0-9]+\.[0-9]+(\.[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9A-Fa-f]+)?$/ { n = split($3, p, "."); if (n == 6) { print $1, $3 } else if (n == 7 && split(p[7], u, "-") == 5 && length(u[1]) == 8 && length(u[2]) == 4 && length(u[3]) == 4 && length(u[4]) == 4 && length(u[5]) == 12) { print $1, p[1] "." p[2] "." p[3] "." p[4] "." p[5] "." p[6] } }'
}
mtalk_pid_label() {
  mtalk_launchctl_apps | awk -v p="$1" '$1 == p { print $2; exit }'
}
mtalk_pid_for_label() {
  [ -n "$\{1:-}" ] || return 0
  mtalk_launchctl_apps | awk -v l="$1" '$2 == l { print $1; exit }'
}
mtalk_live_gui_pids() {
  {
    ls_pid="$(mtalk_gui_pid com.markwai.velo)"
    if [ -n "$ls_pid" ] && [ "$ls_pid" != 0 ] && kill -0 "$ls_pid" 2>/dev/null; then
      printf '%s\n' "$ls_pid"
    fi
    mtalk_launchctl_apps | awk '{ print $1 }' | while read -r lc_pid; do
      if [ -n "$lc_pid" ] && kill -0 "$lc_pid" 2>/dev/null; then
        printf '%s\n' "$lc_pid"
      fi
    done
  } | sort -u
}
mtalk_quit_pid() {
  target_pid="$\{1:-}"
  direct_term="$\{2:-0}"
  if [ -z "$target_pid" ] || [ "$target_pid" = 0 ] || ! kill -0 "$target_pid" 2>/dev/null; then
    return 0
  fi
  WAS_RUNNING=1
  GUI_PID="$target_pid"
  # Ignore SIGHUP once quitting Velo so CLI swaps inside a Velo terminal survive PTY close.
  trap '' HUP
  mtalk_log "==> Quitting Velo (pid $target_pid)..."
  if [ "$direct_term" -eq 1 ]; then
    kill -TERM "$target_pid" 2>/dev/null || true
  else
    osascript -e 'ignoring application responses' -e 'tell application id "com.markwai.velo" to quit' -e 'end ignoring' >/dev/null 2>&1 || true
  fi
  i=0
  while kill -0 "$target_pid" 2>/dev/null && [ "$i" -lt 80 ]; do
    if [ "$direct_term" -eq 0 ] && [ "$i" -eq 20 ]; then
      kill -TERM "$target_pid" 2>/dev/null || true
    fi
    sleep 0.25
    i=$((i + 1))
  done
  if kill -0 "$target_pid" 2>/dev/null; then
    mtalk_log "==> Velo (pid $target_pid) still running after 20s; sending SIGKILL..."
    kill -KILL "$target_pid" 2>/dev/null || true
    k=0
    while kill -0 "$target_pid" 2>/dev/null && [ "$k" -lt 12 ]; do
      sleep 0.25
      k=$((k + 1))
    done
  fi
  if kill -0 "$target_pid" 2>/dev/null; then
    mtalk_err "Velo (pid $target_pid) refused to exit."
    return 1
  fi
}
mtalk_quit_all_live() {
  [ "$DESKTOP_VISIBLE" -eq 1 ] || return 0
  round=0
  while [ "$round" -lt 4 ]; do
    live_pids="$(mtalk_live_gui_pids)"
    if [ -z "$live_pids" ]; then
      return 0
    fi
    for live_pid in $live_pids; do
      mtalk_quit_pid "$live_pid" 0
    done
    round=$((round + 1))
  done
  remaining="$(mtalk_live_gui_pids)"
  if [ -n "$remaining" ]; then
    mtalk_err "Velo is still running (pid $remaining); refusing to replace $APP_PATH while active."
    return 1
  fi
}
mtalk_quit_stale_instances() {
  expected_label="$\{1:-}"
  [ "$DESKTOP_VISIBLE" -eq 1 ] || return 0
  if [ -z "$expected_label" ]; then
    mtalk_err "Missing expected bundle identity for $APP_PATH."
    return 1
  fi
  stale_pids="$(mtalk_launchctl_apps | awk -v e="$expected_label" '$2 != e { print $1 }' | sort -u)"
  for stale_pid in $stale_pids; do
    if kill -0 "$stale_pid" 2>/dev/null; then
      mtalk_log "==> Stopping Velo (pid $stale_pid) still running previous bundle..."
      if ! mtalk_quit_pid "$stale_pid" 1; then
        STALE_QUIT_FAILED=1
        return 1
      fi
    fi
  done
  ls_pid="$(mtalk_gui_pid com.markwai.velo)"
  if [ -n "$ls_pid" ] && [ "$ls_pid" != 0 ] && kill -0 "$ls_pid" 2>/dev/null; then
    ls_label=""
    l_try=0
    while [ "$l_try" -lt 4 ]; do
      ls_label="$(mtalk_pid_label "$ls_pid")"
      [ -n "$ls_label" ] && break
      sleep 0.25
      l_try=$((l_try + 1))
    done
    if [ "$ls_label" = "$expected_label" ]; then
      return 0
    elif [ -n "$ls_label" ]; then
      mtalk_log "==> Stopping Velo (pid $ls_pid) still running previous bundle ($ls_label != $expected_label)..."
      if ! mtalk_quit_pid "$ls_pid" 1; then
        STALE_QUIT_FAILED=1
        return 1
      fi
    else
      mtalk_record_unverified_pid "$ls_pid"
      UNVERIFIED_PID_SEEN=1
      mtalk_err "Velo (pid $ls_pid) bundle identity could not be verified against $expected_label."
      return 1
    fi
  fi
}
mtalk_record_unverified_pid() {
  case " $UNVERIFIED_PIDS " in
    *" $1 "*) ;;
    *) UNVERIFIED_PIDS="$UNVERIFIED_PIDS $1" ;;
  esac
}
mtalk_has_live_unverified_pid() {
  [ "$DESKTOP_VISIBLE" -eq 1 ] || return 1
  for tracked_pid in $UNVERIFIED_PIDS; do
    if kill -0 "$tracked_pid" 2>/dev/null; then
      tracked_label="$(mtalk_pid_label "$tracked_pid")"
      if [ "$tracked_label" != "$EXPECTED_LABEL" ]; then
        return 0
      fi
    fi
  done
  return 1
}
mtalk_verify_tracked_pids() {
  expected_label="$\{1:-}"
  [ "$DESKTOP_VISIBLE" -eq 1 ] || return 0
  for tracked_pid in $UNVERIFIED_PIDS; do
    if ! kill -0 "$tracked_pid" 2>/dev/null; then
      continue
    fi
    tracked_label="$(mtalk_pid_label "$tracked_pid")"
    if [ "$tracked_label" = "$expected_label" ]; then
      continue
    elif [ -n "$tracked_label" ]; then
      mtalk_log "==> Stopping Velo (pid $tracked_pid) still running previous bundle ($tracked_label != $expected_label)..."
      if ! mtalk_quit_pid "$tracked_pid" 1; then
        STALE_QUIT_FAILED=1
        return 1
      fi
    else
      UNVERIFIED_PID_SEEN=1
      mtalk_err "Velo (pid $tracked_pid) is still running and could not be verified against $expected_label."
      return 1
    fi
  done
}
mtalk_acquire_reclaim_flock() {
  # Flock the installation directory itself so all callers share one lock regardless of HOME or VELO_HOME.
  exec 9<"$(dirname "$APP_PATH")"
  if command -v flock >/dev/null 2>&1; then
    if ! flock -w 10 9; then
      exec 9<&-
      return 1
    fi
  elif command -v perl >/dev/null 2>&1; then
    if ! perl -e 'use Fcntl ":flock"; open(my $fh, "<&=", 9) or exit 2; $SIG{ALRM}=sub{exit 1}; alarm(10); flock($fh, LOCK_EX) or exit 1;' 2>/dev/null; then
      exec 9<&-
      return 1
    fi
  else
    exec 9<&-
    mtalk_err "Could not acquire update lock: neither flock nor perl is available."
    return 1
  fi
}
mtalk_release_reclaim_flock() {
  exec 9<&-
}
mtalk_release_lock() {
  if [ "$LOCK_OWNED" -eq 1 ] && [ -n "$LOCK_DIR" ]; then
    mtalk_acquire_reclaim_flock || true
    lock_holder="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
    if [ -z "$lock_holder" ] || [ "$lock_holder" = "$$" ]; then
      rm -rf "$LOCK_DIR" 2>/dev/null || true
    fi
    LOCK_OWNED=0
    mtalk_release_reclaim_flock
  fi
}
mtalk_acquire_lock() {
  LOCK_DIR="$(dirname "$APP_PATH")/.velo-app-swap.lock"
  # Serialize every lock acquisition and stale-lock check with a kernel flock so reclamation is always exclusive.
  if ! mtalk_acquire_reclaim_flock; then
    mtalk_err "Could not acquire update lock ($LOCK_DIR)."
    return 1
  fi
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    LOCK_OWNED=1
    printf '%s\n' "$$" >"$LOCK_DIR/pid"
    mtalk_release_reclaim_flock
    return 0
  fi
  holder="$(cat "$LOCK_DIR/pid" 2>/dev/null || true)"
  case "$holder" in
    ''|*[!0-9]*)
      if [ -n "$(find "$LOCK_DIR" -maxdepth 0 -mmin +1 2>/dev/null || true)" ]; then
        mtalk_log "==> Clearing stale update lock ($LOCK_DIR)."
        rm -rf "$LOCK_DIR" 2>/dev/null || true
        if mkdir "$LOCK_DIR" 2>/dev/null; then
          LOCK_OWNED=1
          printf '%s\n' "$$" >"$LOCK_DIR/pid"
          mtalk_release_reclaim_flock
          return 0
        fi
      fi
      mtalk_release_reclaim_flock
      mtalk_err "Another Velo update is already in progress ($LOCK_DIR)."
      return 1
      ;;
    *)
      if kill -0 "$holder" 2>/dev/null; then
        mtalk_release_reclaim_flock
        mtalk_err "Another Velo update is already in progress (pid $holder)."
        return 1
      fi
      mtalk_log "==> Clearing stale update lock from exited pid $holder."
      rm -rf "$LOCK_DIR" 2>/dev/null || true
      if mkdir "$LOCK_DIR" 2>/dev/null; then
        LOCK_OWNED=1
        printf '%s\n' "$$" >"$LOCK_DIR/pid"
        mtalk_release_reclaim_flock
        return 0
      fi
      ;;
  esac
  mtalk_release_reclaim_flock
  mtalk_err "Could not acquire update lock ($LOCK_DIR)."
  return 1
}
mtalk_reopen() {
  old_pid="$\{1:-}"
  expected_label="$\{2:-}"
  if [ "$DESKTOP_VISIBLE" -eq 0 ]; then
    mtalk_log "==> Launching Velo (desktop session not visible; skipping pid check)..."
    env -u ELECTRON_RUN_AS_NODE open "$APP_PATH"
    return $?
  fi
  if [ -z "$expected_label" ]; then
    mtalk_err "Missing expected bundle identity for $APP_PATH."
    return 1
  fi
  ready_pid="$(mtalk_pid_for_label "$expected_label")"
  if [ -n "$ready_pid" ] && kill -0 "$ready_pid" 2>/dev/null; then
    mtalk_log "==> Velo already running on new bundle (pid $ready_pid)."
    return 0
  fi
  attempt=1
  while [ "$attempt" -le 4 ]; do
    stale_ls_pid="$(mtalk_gui_pid com.markwai.velo)"
    if [ -n "$stale_ls_pid" ] && [ "$stale_ls_pid" != 0 ] && kill -0 "$stale_ls_pid" 2>/dev/null; then
      mtalk_record_unverified_pid "$stale_ls_pid"
    fi
    use_new_instance=0
    if [ "$attempt" -ge 2 ]; then
      use_new_instance=1
    elif [ -n "$stale_ls_pid" ] && [ "$stale_ls_pid" != 0 ] && ! kill -0 "$stale_ls_pid" 2>/dev/null; then
      # LaunchServices still lists the dead coalition pid; plain open can no-op until it clears.
      use_new_instance=1
    fi
    if [ "$use_new_instance" -eq 1 ]; then
      mtalk_log "==> Launching Velo (attempt $attempt/4 with open -n)..."
      env -u ELECTRON_RUN_AS_NODE open -n "$APP_PATH" || true
    else
      mtalk_log "==> Launching Velo (attempt $attempt/4)..."
      env -u ELECTRON_RUN_AS_NODE open "$APP_PATH" || true
    fi
    j=0
    new_pid=""
    stale_restarted=0
    while [ "$j" -lt 20 ]; do
      label_pid="$(mtalk_pid_for_label "$expected_label")"
      if [ -n "$label_pid" ] && kill -0 "$label_pid" 2>/dev/null; then
        mtalk_log "==> Velo relaunched (pid $label_pid)."
        return 0
      fi
      new_pid="$(mtalk_gui_pid com.markwai.velo)"
      if [ -n "$new_pid" ] && [ "$new_pid" != 0 ] && [ "$new_pid" != "$old_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
        actual_label="$(mtalk_pid_label "$new_pid")"
        if [ "$actual_label" = "$expected_label" ]; then
          mtalk_log "==> Velo relaunched (pid $new_pid)."
          return 0
        elif [ -n "$actual_label" ]; then
          mtalk_log "==> Velo (pid $new_pid) launched with stale bundle ($actual_label != $expected_label); restarting..."
          if ! mtalk_quit_pid "$new_pid" 1; then
            STALE_QUIT_FAILED=1
            mtalk_err "Stale Velo (pid $new_pid) refused to exit."
            return 1
          fi
          old_pid="$new_pid"
          stale_restarted=1
          break
        else
          mtalk_record_unverified_pid "$new_pid"
        fi
      fi
      sleep 0.25
      j=$((j + 1))
    done
    if [ "$stale_restarted" -eq 0 ]; then
      if [ -n "$new_pid" ] && [ "$new_pid" != 0 ] && [ "$new_pid" != "$old_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
        UNVERIFIED_PID_SEEN=1
        mtalk_log "==> Velo (pid $new_pid) could not be verified against $expected_label after attempt $attempt."
      else
        mtalk_log "==> Velo did not register a new pid after attempt $attempt (lsappinfo pid=$\{new_pid:-none})."
      fi
    fi
    attempt=$((attempt + 1))
  done
  return 1
}
mtalk_swap_cleanup() {
  result=$?
  trap - EXIT INT TERM HUP
  rollback_failed=0
  # Distinguish a completed replacement rename interrupted before INSTALLED=1 from an incomplete swap.
  if [ "$INSTALLED" -eq 0 ] && [ "$SWAP_STARTED" -eq 1 ] && [ -n "$STAGED_APP" ] && [ ! -e "$STAGED_APP" ] && [ -d "$APP_PATH" ]; then
    INSTALLED=1
  fi
  if [ -n "$OLD_APP" ] && [ ! -e "$APP_PATH" ] && [ -d "$OLD_APP" ]; then
    if ! mv "$OLD_APP" "$APP_PATH"; then
      rollback_failed=1
      result=1
      mtalk_err "Couldn't restore $APP_PATH; previous app kept at $OLD_APP."
    fi
  fi
  if [ "$rollback_failed" -eq 0 ] && { [ "$INSTALLED" -eq 0 ] || [ "$KEEP_STAGE_DIR" -eq 0 ]; } && [ -n "$STAGE_DIR" ]; then
    rm -rf "$STAGE_DIR" || true
  elif [ "$INSTALLED" -eq 1 ] && [ "$KEEP_STAGE_DIR" -ne 0 ] && [ -n "$OLD_APP" ] && [ -d "$OLD_APP" ]; then
    mtalk_err "Previous bundle kept at $OLD_APP because verification did not confirm stale instances exited."
  fi
  if [ -n "$UPDATE_TMP_DIR" ]; then rm -rf "$UPDATE_TMP_DIR" || true; fi
  if [ "$result" -ne 0 ] && [ "$INSTALLED" -eq 1 ]; then
    mtalk_err "The new Velo is installed, but a step after that failed (exit $result)."
  elif [ "$rollback_failed" -ne 0 ]; then
    mtalk_err "Velo update failed (exit $result); previous app could not be restored automatically."
  elif [ "$result" -ne 0 ]; then
    mtalk_err "Velo update failed (exit $result); the installed app is unchanged."
    # Reopen only what this script quit; a refusal before that leaves things as they were.
    if [ -d "$APP_PATH" ] && [ "$WAS_RUNNING" -eq 1 ]; then
      mtalk_refresh_ls "$APP_PATH"
      mtalk_reopen "$GUI_PID" "$(mtalk_expected_label "$APP_PATH")" || true
    fi
  fi
  mtalk_release_reclaim_flock
  mtalk_release_lock
  exit "$result"
}
trap mtalk_swap_cleanup EXIT
trap 'exit 1' INT TERM HUP
# Outside the desktop session (such as over SSH) the running app is invisible, so it can't be quit.
if [ -z "$(mtalk_gui_pid com.apple.dock)" ]; then
  if [ "$\{VELO_ALLOW_NO_DESKTOP_SESSION:-$\{MTALK_ALLOW_NO_DESKTOP_SESSION:-0}}" != 1 ]; then
    mtalk_err "This shell can't see the Mac's desktop session (for example over SSH), so it can't tell whether Velo is open. Run it on the Mac itself, or quit Velo there and rerun with VELO_ALLOW_NO_DESKTOP_SESSION=1."
    exit 1
  fi
  DESKTOP_VISIBLE=0
fi
mtalk_acquire_lock
STAGE_DIR="$(mktemp -d "$(dirname "$APP_PATH")/.velo-update.XXXXXX")"
# Avoid .app names inside /Applications so LaunchServices never registers transient copies.
STAGED_APP="$STAGE_DIR/staged"
OLD_APP="$STAGE_DIR/previous"
# Copy and clear quarantine before interrupting the running app.
ditto "$SOURCE_APP" "$STAGED_APP"
xattr -cr "$STAGED_APP"
mtalk_quit_all_live
mtalk_log "==> Installing $APP_PATH..."
# Preserve OLD_APP from the moment replacement begins until reopen and stale-process verification finish.
KEEP_STAGE_DIR=1
SWAP_STARTED=1
if [ -e "$APP_PATH" ]; then mv "$APP_PATH" "$OLD_APP"; fi
mv "$STAGED_APP" "$APP_PATH"
INSTALLED=1
EXPECTED_LABEL="$(mtalk_expected_label "$APP_PATH")"
if [ "$DESKTOP_VISIBLE" -eq 1 ] && [ -z "$EXPECTED_LABEL" ]; then
  mtalk_err "Could not determine bundle inode for $APP_PATH; refusing to proceed without bundle verification."
  exit 1
fi
mtalk_quit_stale_instances "$EXPECTED_LABEL"
if [ -n "$UPDATE_TMP_DIR" ]; then
  rm -rf "$UPDATE_TMP_DIR" || true
  UPDATE_TMP_DIR=""
fi
# Refresh LaunchServices synchronously so open launches the new bundle inode rather than a stale deleted one.
mtalk_refresh_ls "$APP_PATH"
SERVICE_RESTART_FAILED=0
SERVICE=""
# A service set up before the rename keeps the former label until the migration re-registers it.
for service_label in com.markwai.velo.service com.markwai.mtalk.service; do
  if launchctl print "gui/$(id -u)/$service_label" >/dev/null 2>&1; then
    SERVICE="gui/$(id -u)/$service_label"
    break
  fi
done
if [ -n "$SERVICE" ]; then
  mtalk_log "==> Restarting the background service..."
  launchctl kickstart -k "$SERVICE" || SERVICE_RESTART_FAILED=1
fi
SHOULD_REOPEN=0
if [ "$REOPEN" = always ] || { [ "$REOPEN" = if-running ] && [ "$WAS_RUNNING" -eq 1 ]; }; then
  SHOULD_REOPEN=1
fi
REOPEN_FAILED=0
if [ "$SHOULD_REOPEN" -eq 1 ]; then
  if ! mtalk_reopen "$GUI_PID" "$EXPECTED_LABEL"; then
    mtalk_err "Couldn't reopen Velo; open it from Applications."
    REOPEN_FAILED=1
  fi
fi
if [ "$REOPEN_FAILED" -eq 0 ]; then
  # Re-verify no stale or unresolved process appeared during reopen before removing OLD_APP.
  mtalk_quit_stale_instances "$EXPECTED_LABEL"
  mtalk_verify_tracked_pids "$EXPECTED_LABEL"
  if [ "$SHOULD_REOPEN" -eq 1 ] && [ "$DESKTOP_VISIBLE" -eq 1 ]; then
    verified_pid="$(mtalk_pid_for_label "$EXPECTED_LABEL")"
    if [ -z "$verified_pid" ] || ! kill -0 "$verified_pid" 2>/dev/null; then
      mtalk_log "==> Newly launched Velo exited during stale-instance cleanup; relaunching..."
      if ! mtalk_reopen "$GUI_PID" "$EXPECTED_LABEL"; then
        mtalk_err "Couldn't reopen Velo; open it from Applications."
        REOPEN_FAILED=1
      else
        mtalk_quit_stale_instances "$EXPECTED_LABEL"
        mtalk_verify_tracked_pids "$EXPECTED_LABEL"
        verified_pid="$(mtalk_pid_for_label "$EXPECTED_LABEL")"
        if [ -z "$verified_pid" ] || ! kill -0 "$verified_pid" 2>/dev/null; then
          mtalk_err "Velo exited immediately after relaunch; open it from Applications."
          REOPEN_FAILED=1
        fi
      fi
    fi
  fi
fi
if [ "$REOPEN_FAILED" -eq 0 ]; then
  KEEP_STAGE_DIR=0
  rm -rf "$OLD_APP" || true
  rm -rf "$STAGE_DIR" || true
  STAGE_DIR=""
elif [ "$STALE_QUIT_FAILED" -eq 0 ] && [ "$UNVERIFIED_PID_SEEN" -eq 0 ] && ! mtalk_has_live_unverified_pid && [ -z "$(mtalk_live_gui_pids)" ]; then
  KEEP_STAGE_DIR=0
  rm -rf "$OLD_APP" || true
  rm -rf "$STAGE_DIR" || true
  STAGE_DIR=""
fi
if [ "$SERVICE_RESTART_FAILED" -ne 0 ]; then
  mtalk_err "Velo updated, but the background service could not restart."
  exit 1
fi
if [ "$REOPEN_FAILED" -ne 0 ]; then
  exit 1
fi
mtalk_log "==> Updated $APP_PATH."
# --- end Velo app swap ---
`.replaceAll("$\\{", "${");

/** The detached script the in-app and CLI updaters run; it appends to the durable swap log. */
export function renderAppSwapHelper(input: {
  readonly targetTag: string;
  readonly sourceApp: string;
  readonly tmpDir: string;
  readonly reopen: "always" | "if-running";
  readonly logPath?: string;
}): string {
  const logPath = input.logPath ?? defaultSwapLogPath();
  return [
    "#!/bin/sh",
    "set -eu",
    `exec >>${shellSingleQuote(logPath)} 2>&1`,
    "echo ''",
    `printf '[%s] === installing %s ===\\n' "$(date '+%Y-%m-%d %H:%M:%S %Z')" ${shellSingleQuote(input.targetTag)}`,
    "sleep 0.8",
    `SOURCE_APP=${shellSingleQuote(input.sourceApp)}`,
    `UPDATE_TMP_DIR=${shellSingleQuote(input.tmpDir)}`,
    `APP_PATH=${shellSingleQuote(MAC_APP_PATH)}`,
    `REOPEN=${input.reopen}`,
    POSIX_CONFIGURED_HOME,
    APP_SWAP_SCRIPT,
  ].join("\n");
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function downloadToFile(
  url: string,
  destPath: string,
  archiveName: string,
  signal?: AbortSignal,
): Promise<string> {
  let arrayBuffer: ArrayBuffer;
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "Velo-Updater" },
      redirect: "follow",
      signal: combineFetchSignal(ARCHIVE_FETCH_TIMEOUT_MS, signal),
    });
    if (!response.ok) {
      throw new Error(`Download failed (${response.status}) for ${url}`);
    }
    arrayBuffer = await response.arrayBuffer();
  } catch (cause) {
    if (isTimeoutError(cause)) {
      throw new Error(`Downloading ${archiveName} timed out.`, { cause });
    }
    throw cause;
  }
  if (signal?.aborted) {
    throw new Error("Update cancelled.");
  }
  const buffer = Buffer.from(arrayBuffer);
  NodeFS.writeFileSync(destPath, buffer);
  return NodeCrypto.createHash("sha256").update(buffer).digest("hex").toLowerCase();
}

export interface VeloUpdateServiceShape {
  readonly check: (tag?: string) => Effect.Effect<VeloUpdateCheckResult, VeloRemoteError>;
  readonly apply: (
    input: VeloUpdateApplyInput,
    options?: { readonly reopen?: "always" | "if-running"; readonly wait?: boolean },
  ) => Effect.Effect<VeloUpdateApplyResult, VeloRemoteError>;
  readonly getLog: () => Effect.Effect<VeloUpdateLogResult, VeloRemoteError>;
}

export class VeloUpdateService extends Context.Service<VeloUpdateService, VeloUpdateServiceShape>()(
  "t3/velo/remote/VeloUpdateService",
) {}

function isSafeAssetBasename(assetName: string): boolean {
  if (
    !assetName ||
    assetName.includes("..") ||
    assetName.includes("/") ||
    assetName.includes("\\")
  ) {
    return false;
  }
  return NodePath.basename(assetName) === assetName;
}

function make(options?: {
  readonly logsDir?: string;
  readonly baseDir?: string;
  readonly dbPath?: string;
  readonly requireSupervised?: boolean;
  readonly countActiveTurns?: () => Effect.Effect<
    { readonly ok: true; readonly count: number } | { readonly ok: false; readonly reason: string }
  >;
}): VeloUpdateServiceShape {
  const baseDir = options?.baseDir ?? defaultVeloBaseDir();
  const dbPath = options?.dbPath ?? NodePath.join(baseDir, "userdata", "statev2.sqlite");
  // Capture the running bundle's stamp once at boot so a disk swap cannot fool an un-restarted server.
  const bootBuildInfo = readBundledBuildInfo(
    baseDir,
    options?.requireSupervised !== undefined
      ? { requireSupervised: options.requireSupervised }
      : undefined,
  );
  const swapLogPath = defaultSwapLogPath(options?.logsDir);
  let activeSwapLogPath = swapLogPath;
  let activeUpdate: { tag: string; expiresAt: number | null; requestId?: string } | null = null;

  const probeActiveWork = (): Effect.Effect<
    { readonly ok: true; readonly count: number } | { readonly ok: false; readonly reason: string }
  > =>
    options?.countActiveTurns
      ? options.countActiveTurns()
      : Effect.sync(() => probeActiveAgentTurnsFromFile(dbPath));

  const currentBuildInfo = (): BundledMtalkBuildInfo => ({
    ...bootBuildInfo,
    canSelfUpdate: canSelfUpdateMacApp(bootBuildInfo.platform),
  });

  const toPublicBuildInfo = (info: BundledMtalkBuildInfo): VeloBuildInfo => ({
    releaseTag: info.releaseTag,
    commit: info.commit,
    builtAt: info.builtAt,
    releaseRepo: info.releaseRepo,
    arch: info.arch,
    platform: info.platform,
    canSelfUpdate: info.canSelfUpdate,
    ...(info.shellCompatHash !== undefined ? { shellCompatHash: info.shellCompatHash } : {}),
    ...(info.nativeRuntimeHash !== undefined ? { nativeRuntimeHash: info.nativeRuntimeHash } : {}),
    ...(info.shellBuildId !== undefined ? { shellBuildId: info.shellBuildId } : {}),
    ...(info.appCodeBuildId !== undefined ? { appCodeBuildId: info.appCodeBuildId } : {}),
    ...(info.overlayActive !== undefined ? { overlayActive: info.overlayActive } : {}),
    ...(info.overlaySupported !== undefined ? { overlaySupported: info.overlaySupported } : {}),
    ...(info.components !== undefined ? { components: info.components } : {}),
  });

  const check: VeloUpdateServiceShape["check"] = Effect.fn("VeloUpdateService.check")(
    function* (tag) {
      const current = currentBuildInfo();
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const release = yield* Effect.tryPromise({
        try: (signal) => fetchGitHubRelease(current.releaseRepo, tag, fetch, signal),
        catch: (cause) =>
          new VeloRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      const fetchedManifest = yield* Effect.promise((signal) =>
        fetchReleaseManifest(release, signal),
      );
      const activeProbe = yield* probeActiveWork();
      return buildUpdateCheckResult(current, release, checkedAt, {
        manifest: fetchedManifest?.manifest ?? null,
        ...(activeProbe.ok ? { activeTurnCount: activeProbe.count } : {}),
      });
    },
  );

  const getLog: VeloUpdateServiceShape["getLog"] = Effect.fn("VeloUpdateService.getLog")(
    function* () {
      return yield* Effect.sync(() =>
        readSwapLogSnapshot(activeSwapLogPath, toPublicBuildInfo(currentBuildInfo())),
      );
    },
  );

  const checkActiveWorkGate = Effect.fn("VeloUpdateService.checkActiveWorkGate")(function* (input: {
    readonly force: boolean;
    readonly targetTag: string;
    readonly plannedTier: "app-code" | "full-shell";
  }) {
    if (input.force) return null;
    const probe = yield* probeActiveWork();
    if (!probe.ok) {
      return yield* new VeloRemoteError({
        message: `Could not inspect active agent work (${probe.reason}). Wait or retry with force to override.`,
      });
    }
    if (probe.count > 0) {
      const workWord = probe.count === 1 ? "active agent task" : "active agent tasks";
      return {
        started: false,
        targetTag: input.targetTag,
        tier: input.plannedTier,
        blockedByActiveWork: true,
        activeTurnCount: probe.count,
        message: `${probe.count} ${workWord} running on this Mac. Wait for them to finish or restart anyway.`,
      } satisfies VeloUpdateApplyResult;
    }
    return null;
  });

  const apply: VeloUpdateServiceShape["apply"] = Effect.fn("VeloUpdateService.apply")(
    function* (input, applyOptions) {
      const current = currentBuildInfo();
      if (!current.canSelfUpdate) {
        return yield* new VeloRemoteError({
          message:
            "In-app self-update is only available for macOS /Applications/Velo.app installations.",
        });
      }
      // When overlays are unavailable, every update is a full `.app` swap and can fail fast before fetching.
      if (!current.overlaySupported) {
        const desktopOk = yield* Effect.tryPromise({
          try: (signal) => checkMacDesktopSession(signal),
          catch: () => new VeloRemoteError({ message: NO_DESKTOP_SESSION_MESSAGE }),
        });
        if (!desktopOk) {
          return yield* new VeloRemoteError({ message: NO_DESKTOP_SESSION_MESSAGE });
        }
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (activeUpdate?.requestId && current.shellBuildId) {
        const lastStatus = yield* Effect.promise(() =>
          readJsonFile<VeloOverlayStatus>(overlayStatusPath(baseDir, current.shellBuildId!)),
        );
        if (
          lastStatus &&
          lastStatus.requestId === activeUpdate.requestId &&
          (lastStatus.state === "succeeded" ||
            lastStatus.state === "failed" ||
            lastStatus.state === "rolled-back")
        ) {
          activeUpdate = null;
        }
      }
      if (
        activeUpdate !== null &&
        activeUpdate.expiresAt !== null &&
        nowMs >= activeUpdate.expiresAt
      ) {
        activeUpdate = null;
      }
      if (activeUpdate !== null) {
        return yield* new VeloRemoteError({
          message: `An update to ${activeUpdate.tag} is already in progress on this Mac.`,
        });
      }
      if (
        current.shellBuildId &&
        NodeFS.existsSync(overlayTrialPath(baseDir, current.shellBuildId)) &&
        isOverlaySupervisorAliveSync(baseDir, current.shellBuildId)
      ) {
        return yield* new VeloRemoteError({
          message: "An app-code overlay trial is already in progress on this Mac.",
        });
      }
      activeUpdate = { tag: input.tag ?? "latest", expiresAt: null };

      let keepLockForRestart = false;
      let preparedTmpDir: string | null = null;
      return yield* Effect.gen(function* () {
        const release = yield* Effect.tryPromise({
          try: (signal) => fetchGitHubRelease(current.releaseRepo, input.tag, fetch, signal),
          catch: (cause) =>
            new VeloRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const fetchedManifest = yield* Effect.promise((signal) =>
          fetchReleaseManifest(release, signal),
        );
        const manifest = fetchedManifest?.manifest ?? null;
        const initialProbe = yield* probeActiveWork();
        const checkResult = buildUpdateCheckResult(current, release, checkedAt, {
          manifest,
          ...(initialProbe.ok ? { activeTurnCount: initialProbe.count } : {}),
        });
        if (!checkResult.latestTag || !checkResult.assetUrl || !checkResult.checksumsUrl) {
          return yield* new VeloRemoteError({
            message: `Release does not contain ${macArchiveName(current.arch)} and SHA256SUMS.`,
          });
        }

        const targetTag = checkResult.latestTag;
        if (
          input.tag === undefined &&
          isReleaseOlderThanBuild({
            current,
            targetTag,
            targetPublishedAt: checkResult.latestPublishedAt,
          })
        ) {
          return yield* new VeloRemoteError({
            message: `${targetTag} is older than the installed build (${current.releaseTag ?? "local build"}).`,
          });
        }
        if (activeUpdate) activeUpdate.tag = targetTag;

        const plannedTier =
          checkResult.plannedTier === "app-code" ? ("app-code" as const) : ("full-shell" as const);

        const initialBlock = yield* checkActiveWorkGate({
          force: Boolean(input.force),
          targetTag,
          plannedTier,
        });
        if (initialBlock) return initialBlock;

        if (plannedTier === "app-code" && manifest && fetchedManifest && current.shellBuildId) {
          if (!isSafeAssetBasename(manifest.appCode.assetName)) {
            return yield* new VeloRemoteError({
              message: `Release ${targetTag} manifest contains an invalid asset name: ${manifest.appCode.assetName}.`,
            });
          }
          const appCodeAsset = (release.assets ?? []).find(
            (asset) => asset.name === manifest.appCode.assetName,
          );
          const appCodeUrl = appCodeAsset?.browser_download_url?.trim();
          if (!appCodeUrl) {
            return yield* new VeloRemoteError({
              message: `Release ${targetTag} manifest references ${manifest.appCode.assetName}, which is missing from release assets.`,
            });
          }

          const downloaded = yield* Effect.tryPromise({
            try: async (signal) => {
              const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-overlay-"));
              try {
                const checksumsResp = await fetch(checkResult.checksumsUrl!, {
                  headers: { "User-Agent": "Velo-Updater" },
                  redirect: "follow",
                  signal: combineFetchSignal(METADATA_FETCH_TIMEOUT_MS, signal),
                });
                if (!checksumsResp.ok) {
                  throw new Error(`Failed to fetch SHA256SUMS (${checksumsResp.status}).`);
                }
                const checksumsText = await checksumsResp.text();
                const expectedManifestSha = parseSha256Sums(
                  checksumsText,
                  VELO_RELEASE_MANIFEST_FILENAME,
                );
                if (!expectedManifestSha) {
                  throw new Error(`SHA256SUMS did not list ${VELO_RELEASE_MANIFEST_FILENAME}.`);
                }
                if (expectedManifestSha !== fetchedManifest.sha256) {
                  throw new Error(`Checksum mismatch for ${VELO_RELEASE_MANIFEST_FILENAME}.`);
                }
                const expectedSha = parseSha256Sums(checksumsText, manifest.appCode.assetName);
                if (!expectedSha) {
                  throw new Error(`SHA256SUMS did not list ${manifest.appCode.assetName}.`);
                }
                if (expectedSha !== manifest.appCode.sha256.toLowerCase()) {
                  throw new Error(`Manifest digest mismatch for ${manifest.appCode.assetName}.`);
                }
                const tarballPath = NodePath.join(tmpDir, manifest.appCode.assetName);
                const actualSha = await downloadToFile(
                  appCodeUrl,
                  tarballPath,
                  manifest.appCode.assetName,
                  signal,
                );
                if (actualSha !== expectedSha) {
                  throw new Error(
                    `Checksum mismatch for ${manifest.appCode.assetName}. Expected ${expectedSha}, got ${actualSha}.`,
                  );
                }
                return { tmpDir, tarballPath, actualSha };
              } catch (err) {
                NodeFS.rmSync(tmpDir, { recursive: true, force: true });
                throw err;
              }
            },
            catch: (cause) =>
              new VeloRemoteError({
                message: cause instanceof Error ? cause.message : String(cause),
              }),
          });
          preparedTmpDir = downloaded.tmpDir;

          // Re-check active work immediately before staging activation so turns started during download are protected.
          const preActivateBlock = yield* checkActiveWorkGate({
            force: Boolean(input.force),
            targetTag,
            plannedTier: "app-code",
          });
          if (preActivateBlock) return preActivateBlock;

          if (
            NodeFS.existsSync(overlayTrialPath(baseDir, current.shellBuildId)) &&
            isOverlaySupervisorAliveSync(baseDir, current.shellBuildId)
          ) {
            return yield* new VeloRemoteError({
              message: "An app-code overlay trial is already in progress on this Mac.",
            });
          }

          const appCodeBuildId = manifest.appCode.buildId ?? downloaded.actualSha.slice(0, 16);
          if (!input.force) {
            const candidateBaseId = overlayBaseGenerationId({
              releaseTag: targetTag,
              appCodeBuildId,
            });
            const failedRecord = yield* Effect.promise(() =>
              readJsonFile<VeloOverlayFailedRecord>(
                overlayFailedPath(baseDir, current.shellBuildId!),
              ),
            );
            const priorFailure = failedRecord?.failed[candidateBaseId];
            if (priorFailure) {
              return yield* new VeloRemoteError({
                message: `Skipped previously failed app-code update ${targetTag} (${priorFailure.reason}). Pass force to retry.`,
              });
            }
          }

          const staged = yield* Effect.tryPromise({
            try: () =>
              stageOverlayFromTarball({
                baseDir,
                shellBuildId: current.shellBuildId!,
                tarballPath: downloaded.tarballPath,
                bundledClientDir: resolveBundledClientDir(),
                ...(input.force ? { force: true } : {}),
                meta: {
                  releaseTag: targetTag,
                  commit: manifest.commit,
                  builtAt: manifest.builtAt,
                  appCodeBuildId,
                  shellBuildId: current.shellBuildId!,
                  shellCompatHash: manifest.shellCompatHash,
                  nativeRuntimeHash: manifest.nativeRuntimeHash,
                  source: "release",
                },
              }),
            catch: (cause) =>
              new VeloRemoteError({
                message: cause instanceof Error ? cause.message : String(cause),
              }),
          });

          if (!applyOptions?.wait) {
            keepLockForRestart = true;
            const handoffAt = yield* Clock.currentTimeMillis;
            activeUpdate = {
              tag: targetTag,
              expiresAt: handoffAt + OVERLAY_WAIT_TIMEOUT_MS,
              requestId: staged.request.requestId,
            };
            return {
              started: true,
              targetTag,
              tier: "app-code" as const,
              requestId: staged.request.requestId,
              message: `Verified ${targetTag}. Updating app code without restarting Velo.app…`,
            };
          }

          // When called from standalone CLI (`wait: true`) while Velo.app is closed, do not hang waiting.
          if (!isOverlaySupervisorAliveSync(baseDir, current.shellBuildId)) {
            return {
              started: true,
              targetTag,
              tier: "app-code" as const,
              requestId: staged.request.requestId,
              message: `Verified ${targetTag} and staged app-code overlay; Velo.app is not running, so it will activate on next launch.`,
            };
          }

          const statusFile = overlayStatusPath(baseDir, current.shellBuildId);
          const deadline = (yield* Clock.currentTimeMillis) + OVERLAY_WAIT_TIMEOUT_MS;
          let supervisorMissingSince: number | null = null;
          while ((yield* Clock.currentTimeMillis) < deadline) {
            const status = yield* Effect.promise(() => readJsonFile<VeloOverlayStatus>(statusFile));
            if (status && status.requestId === staged.request.requestId) {
              if (status.state === "succeeded") {
                return {
                  started: true,
                  targetTag,
                  tier: "app-code" as const,
                  requestId: staged.request.requestId,
                  message: status.message,
                };
              }
              if (status.state === "failed" || status.state === "rolled-back") {
                return yield* new VeloRemoteError({ message: status.message });
              }
            }
            if (!isOverlaySupervisorAliveSync(baseDir, current.shellBuildId)) {
              const nowPoll = yield* Clock.currentTimeMillis;
              supervisorMissingSince ??= nowPoll;
              if (nowPoll - supervisorMissingSince >= 5_000) {
                return {
                  started: true,
                  targetTag,
                  tier: "app-code" as const,
                  requestId: staged.request.requestId,
                  message: `Verified ${targetTag} and staged app-code overlay; Velo.app is not running, so it will activate on next launch.`,
                };
              }
            } else {
              supervisorMissingSince = null;
            }
            yield* Effect.sleep(OVERLAY_WAIT_POLL_MS);
          }

          return yield* new VeloRemoteError({
            message: `Timed out waiting for Velo.app to activate app-code overlay ${targetTag}.`,
          });
        }

        // Full `.app` swap requires a visible macOS desktop session so LaunchServices can relaunch.
        const desktopOk = yield* Effect.tryPromise({
          try: (signal) => checkMacDesktopSession(signal),
          catch: () => new VeloRemoteError({ message: NO_DESKTOP_SESSION_MESSAGE }),
        });
        if (!desktopOk) {
          return yield* new VeloRemoteError({ message: NO_DESKTOP_SESSION_MESSAGE });
        }

        const archiveName = macArchiveName(current.arch);
        const prepared = yield* Effect.tryPromise({
          try: async (signal) => {
            const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-update-"));
            try {
              let checksumsText: string;
              try {
                const checksumsResp = await fetch(checkResult.checksumsUrl!, {
                  headers: { "User-Agent": "Velo-Updater" },
                  redirect: "follow",
                  signal: combineFetchSignal(METADATA_FETCH_TIMEOUT_MS, signal),
                });
                if (!checksumsResp.ok) {
                  throw new Error(`Failed to fetch SHA256SUMS (${checksumsResp.status}).`);
                }
                checksumsText = await checksumsResp.text();
              } catch (cause) {
                if (isTimeoutError(cause)) {
                  throw new Error("Fetching SHA256SUMS timed out.", { cause });
                }
                throw cause;
              }
              if (signal.aborted) {
                throw new Error("Update cancelled.");
              }
              const expectedSha = parseSha256Sums(checksumsText, archiveName);
              if (!expectedSha) {
                throw new Error(`SHA256SUMS did not list ${archiveName}.`);
              }

              const archivePath = NodePath.join(tmpDir, archiveName);
              const actualSha = await downloadToFile(
                checkResult.assetUrl!,
                archivePath,
                archiveName,
                signal,
              );
              if (signal.aborted) {
                throw new Error("Update cancelled.");
              }
              if (actualSha !== expectedSha) {
                throw new Error(
                  `Checksum mismatch for ${archiveName}. Expected ${expectedSha}, got ${actualSha}.`,
                );
              }

              NodeChildProcess.execFileSync("tar", ["-xzf", archivePath, "-C", tmpDir], {
                stdio: "ignore",
              });
              const extractedApp = NodePath.join(tmpDir, "Velo.app");
              if (!NodeFS.existsSync(NodePath.join(extractedApp, "Contents", "MacOS", "Velo"))) {
                throw new Error("Downloaded archive did not contain a valid Velo.app bundle.");
              }
              return { tmpDir, extractedApp };
            } catch (err) {
              NodeFS.rmSync(tmpDir, { recursive: true, force: true });
              throw err;
            }
          },
          catch: (cause) =>
            new VeloRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
        preparedTmpDir = prepared.tmpDir;

        // Re-check active work immediately before handing off to the `.app` swap script.
        const preSwapBlock = yield* checkActiveWorkGate({
          force: Boolean(input.force),
          targetTag,
          plannedTier: "full-shell",
        });
        if (preSwapBlock) return preSwapBlock;

        // Spawn and post-handoff lock retention are atomic so an interrupt cannot clear the lock after spawn.
        yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const resolvedLogPath = prepareSwapLogPath(swapLogPath);
            activeSwapLogPath = resolvedLogPath;
            const child = yield* Effect.try({
              try: () => {
                const swapScriptPath = NodePath.join(prepared.tmpDir, "swap-mtalk.sh");
                const scriptContent = renderAppSwapHelper({
                  targetTag,
                  sourceApp: prepared.extractedApp,
                  tmpDir: prepared.tmpDir,
                  reopen: applyOptions?.reopen ?? "always",
                  logPath: resolvedLogPath,
                });
                NodeFS.writeFileSync(swapScriptPath, scriptContent, { mode: 0o700 });

                // Its own session, so it outlives the app it replaces and the terminal that ran it.
                return NodeChildProcess.spawn("/bin/sh", [swapScriptPath], {
                  detached: true,
                  stdio: "ignore",
                });
              },
              catch: (cause) =>
                new VeloRemoteError({
                  message: cause instanceof Error ? cause.message : String(cause),
                }),
            });
            preparedTmpDir = null;
            if (!applyOptions?.wait) {
              child.once("error", () => {});
              child.unref();
              keepLockForRestart = true;
              const handoffAt = yield* Clock.currentTimeMillis;
              activeUpdate = { tag: targetTag, expiresAt: handoffAt + IN_FLIGHT_RESET_TIMEOUT_MS };
              return;
            }
            const code = yield* restore(
              Effect.tryPromise({
                try: () =>
                  new Promise<number | null>((resolve) => {
                    child.once("exit", resolve);
                    child.once("error", () => resolve(null));
                  }),
                catch: (cause) =>
                  new VeloRemoteError({
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
              }),
            );
            if (code !== 0) {
              return yield* new VeloRemoteError({
                message: `The update to ${targetTag} did not finish cleanly:\n${readLogTail(resolvedLogPath)}\nFull log: ${resolvedLogPath}`,
              });
            }
          }),
        );

        return {
          started: true,
          targetTag,
          tier: "full-shell" as const,
          message: applyOptions?.wait
            ? `Updated /Applications/Velo.app to ${targetTag}.`
            : `Verified ${targetTag}. Restarting Velo to install update...`,
        };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (preparedTmpDir !== null) {
              NodeFS.rmSync(preparedTmpDir, { recursive: true, force: true });
              preparedTmpDir = null;
            }
            if (!keepLockForRestart) activeUpdate = null;
          }),
        ),
      );
    },
  );

  return VeloUpdateService.of({ check, apply, getLog });
}

export const layer = Layer.effect(
  VeloUpdateService,
  Effect.gen(function* () {
    const serverConfig = yield* Effect.serviceOption(ServerConfig);
    const sqlClient = yield* Effect.serviceOption(SqlClient.SqlClient);
    return make({
      // Live server processes only support overlays when Electron actually supervises them;
      // standalone CLI invocations (`ServerConfig` absent) check installed desktop capabilities.
      requireSupervised: Option.isSome(serverConfig),
      ...(Option.isSome(serverConfig)
        ? {
            logsDir: serverConfig.value.logsDir,
            baseDir: serverConfig.value.baseDir,
            dbPath: serverConfig.value.dbPath,
          }
        : {}),
      ...(Option.isSome(sqlClient)
        ? {
            countActiveTurns: () =>
              countActiveAgentTurns().pipe(
                Effect.provideService(SqlClient.SqlClient, sqlClient.value),
                Effect.map((count) => ({ ok: true as const, count })),
                Effect.catch((cause) =>
                  Effect.succeed({
                    ok: false as const,
                    reason: cause instanceof Error ? cause.message : String(cause),
                  }),
                ),
              ),
          }
        : {}),
    });
  }),
);
