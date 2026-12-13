// @effect-diagnostics globalFetch:off
// @effect-diagnostics globalFetchInEffect:off
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Spawning detached macOS app-bundle swap helper and tar extraction.
import * as NodeChildProcess from "node:child_process";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- SHA-256 verification of downloaded GitHub Release archive.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Reading bundled build info and staging update archive.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Path joins for update staging.
import * as NodePath from "node:path";

import {
  MtalkRemoteError,
  type MtalkBuildInfo,
  type MtalkUpdateApplyInput,
  type MtalkUpdateApplyResult,
  type MtalkUpdateCheckResult,
  type MtalkUpdateLogResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { ServerConfig } from "../../config.ts";

const MTALK_BUILD_INFO_FILENAME = "mtalk-build-info.json";
const DEFAULT_MTALK_RELEASE_REPO = "markwai/mTalk";
const MAC_APP_PATH = "/Applications/mTalk.app";
const METADATA_FETCH_TIMEOUT_MS = 30_000;
const ARCHIVE_FETCH_TIMEOUT_MS = 10 * 60_000;
const IN_FLIGHT_RESET_TIMEOUT_MS = 2 * 60_000;
const MAX_SWAP_LOG_BYTES = 128 * 1024;
const TRIMMED_SWAP_LOG_BYTES = 64 * 1024;
const MAX_TAIL_READ_BYTES = 64 * 1024;
const MAX_READ_LOG_LINES = 150;
const MAX_READ_LOG_BYTES = 16 * 1024;
const NO_DESKTOP_SESSION_MESSAGE =
  "This shell can't see the Mac's desktop session (for example over SSH), so it can't tell whether mTalk is open. Run it on the Mac itself, or quit mTalk there and rerun with MTALK_ALLOW_NO_DESKTOP_SESSION=1.";

export interface BundledMtalkBuildInfo extends MtalkBuildInfo {
  readonly githubClientId: string | null;
}

interface RawBuildInfoFile {
  readonly releaseTag?: unknown;
  readonly commit?: unknown;
  readonly builtAt?: unknown;
  readonly releaseRepo?: unknown;
  readonly arch?: unknown;
  readonly githubClientId?: unknown;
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
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const packagedResources = import.meta.url.match(
    /^(file:\/\/.*\.app\/Contents\/Resources)\//,
  )?.[1];
  const path = resourcesPath?.trim()
    ? NodePath.join(resourcesPath, MTALK_BUILD_INFO_FILENAME)
    : packagedResources
      ? decodeURIComponent(new URL(`${packagedResources}/${MTALK_BUILD_INFO_FILENAME}`).pathname)
      : null;
  let raw: RawBuildInfoFile | null = null;
  if (path) {
    try {
      raw = JSON.parse(NodeFS.readFileSync(path, "utf8")) as RawBuildInfoFile;
    } catch {
      // About identifies only this running bundle, never an installed fallback.
    }
  }
  return {
    commit: typeof raw?.commit === "string" && raw.commit.trim() ? raw.commit.trim() : null,
    builtAt: typeof raw?.builtAt === "string" && raw.builtAt.trim() ? raw.builtAt.trim() : null,
  };
}

export function readBundledBuildInfo(): BundledMtalkBuildInfo {
  const platform = HostProcess.Platform.defaultValue();
  const arch = normalizeArch(HostProcess.Architecture.defaultValue());
  const candidates: Array<string> = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (typeof resourcesPath === "string" && resourcesPath.trim()) {
    candidates.push(NodePath.join(resourcesPath, MTALK_BUILD_INFO_FILENAME));
  }
  if (platform === "darwin") {
    candidates.push(
      NodePath.join(MAC_APP_PATH, "Contents", "Resources", MTALK_BUILD_INFO_FILENAME),
    );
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

  const releaseRepo = DEFAULT_MTALK_RELEASE_REPO;

  const githubClientId =
    process.env.MTALK_GITHUB_CLIENT_ID?.trim() ||
    (typeof raw?.githubClientId === "string" && raw.githubClientId.trim()
      ? raw.githubClientId.trim()
      : null);

  return {
    releaseTag:
      typeof raw?.releaseTag === "string" && raw.releaseTag.trim() ? raw.releaseTag.trim() : null,
    commit: typeof raw?.commit === "string" && raw.commit.trim() ? raw.commit.trim() : null,
    builtAt: typeof raw?.builtAt === "string" && raw.builtAt.trim() ? raw.builtAt.trim() : null,
    releaseRepo,
    arch: typeof raw?.arch === "string" && raw.arch.trim() ? normalizeArch(raw.arch.trim()) : arch,
    platform,
    canSelfUpdate: canSelfUpdateMacApp(platform),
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
        "User-Agent": "mTalk-Updater",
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
  readonly current: Pick<MtalkBuildInfo, "releaseTag" | "builtAt">;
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

function buildUpdateCheckResult(
  current: BundledMtalkBuildInfo,
  release: GitHubReleaseResponse,
  checkedAt: string,
): MtalkUpdateCheckResult {
  const archiveName = `mTalk-darwin-${current.arch}.tar.gz`;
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
  return {
    current: {
      releaseTag: current.releaseTag,
      commit: current.commit,
      builtAt: current.builtAt,
      releaseRepo: current.releaseRepo,
      arch: current.arch,
      platform: current.platform,
      canSelfUpdate: current.canSelfUpdate,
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
  };
}

export function defaultSwapLogPath(logsDir?: string): string {
  if (logsDir) return NodePath.join(logsDir, "mtalk-update.log");
  const baseDir =
    process.env.MTALK_HOME?.trim() ||
    process.env.T3CODE_HOME?.trim() ||
    NodePath.join(NodeOS.homedir(), ".mtalk");
  return NodePath.join(baseDir, "userdata", "logs", "mtalk-update.log");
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
    return NodePath.join(NodeOS.tmpdir(), "mtalk-update.log");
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

export function readSwapLogSnapshot(
  logPath: string,
  current: MtalkBuildInfo,
): MtalkUpdateLogResult {
  const redactedPath = redactHomePath(logPath);
  try {
    const stat = NodeFS.statSync(logPath);
    const tail = readTailText(logPath, stat.size);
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
  if (process.env.MTALK_ALLOW_NO_DESKTOP_SESSION === "1") return Promise.resolve(true);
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
 * APP_PATH, REOPEN and UPDATE_TMP_DIR first, so an exported variable can't pick what it deletes.
 * Shell `${` is written `$\{`, since a template literal can't hold it.
 */
export const APP_SWAP_SCRIPT =
  String.raw`# --- mTalk app swap (from MtalkUpdateService.ts APP_SWAP_SCRIPT; keep identical) ---
WAS_RUNNING=0
INSTALLED=0
DESKTOP_VISIBLE=1
STAGE_DIR=""
OLD_APP=""
GUI_PID=""
mtalk_log() {
  printf '[%s] %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*"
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
mtalk_reopen() {
  old_pid="$\{1:-}"
  if [ "$DESKTOP_VISIBLE" -eq 0 ]; then
    mtalk_log "==> Launching mTalk (desktop session not visible; skipping pid check)..."
    env -u ELECTRON_RUN_AS_NODE open "$APP_PATH"
    return $?
  fi
  attempt=1
  while [ "$attempt" -le 4 ]; do
    if [ "$attempt" -eq 4 ]; then
      mtalk_log "==> Launching mTalk (attempt $attempt/4 with open -n)..."
      env -u ELECTRON_RUN_AS_NODE open -n "$APP_PATH" || true
    else
      mtalk_log "==> Launching mTalk (attempt $attempt/4)..."
      env -u ELECTRON_RUN_AS_NODE open "$APP_PATH" || true
    fi
    j=0
    new_pid=""
    while [ "$j" -lt 20 ]; do
      new_pid="$(mtalk_gui_pid com.markwai.mtalk)"
      if [ -n "$new_pid" ] && [ "$new_pid" != 0 ] && [ "$new_pid" != "$old_pid" ] && kill -0 "$new_pid" 2>/dev/null; then
        mtalk_log "==> mTalk relaunched (pid $new_pid)."
        return 0
      fi
      sleep 0.25
      j=$((j + 1))
    done
    mtalk_log "==> mTalk did not register a new pid after attempt $attempt (lsappinfo pid=$\{new_pid:-none})."
    attempt=$((attempt + 1))
  done
  return 1
}
mtalk_swap_cleanup() {
  result=$?
  trap - EXIT INT TERM HUP
  rollback_failed=0
  if [ -n "$OLD_APP" ] && [ ! -e "$APP_PATH" ] && [ -d "$OLD_APP" ]; then
    if ! mv "$OLD_APP" "$APP_PATH"; then
      rollback_failed=1
      result=1
      mtalk_log "Couldn't restore $APP_PATH; previous app kept at $OLD_APP." >&2
    fi
  fi
  if [ "$rollback_failed" -eq 0 ] && [ -n "$STAGE_DIR" ]; then rm -rf "$STAGE_DIR" || true; fi
  if [ -n "$UPDATE_TMP_DIR" ]; then rm -rf "$UPDATE_TMP_DIR" || true; fi
  if [ "$result" -ne 0 ] && [ "$INSTALLED" -eq 1 ]; then
    mtalk_log "The new mTalk is installed, but a step after that failed (exit $result)." >&2
  elif [ "$rollback_failed" -ne 0 ]; then
    mtalk_log "mTalk update failed (exit $result); previous app could not be restored automatically." >&2
  elif [ "$result" -ne 0 ]; then
    mtalk_log "mTalk update failed (exit $result); the installed app is unchanged." >&2
    # Reopen only what this script quit; a refusal before that leaves things as they were.
    if [ -d "$APP_PATH" ] && [ "$WAS_RUNNING" -eq 1 ]; then
      mtalk_refresh_ls "$APP_PATH"
      mtalk_reopen "$GUI_PID" || true
    fi
  fi
  exit "$result"
}
trap mtalk_swap_cleanup EXIT
trap 'exit 1' INT TERM HUP
# Outside the desktop session (such as over SSH) the running app is invisible, so it can't be quit.
if [ -z "$(mtalk_gui_pid com.apple.dock)" ]; then
  if [ "$\{MTALK_ALLOW_NO_DESKTOP_SESSION:-0}" != 1 ]; then
    mtalk_log "This shell can't see the Mac's desktop session (for example over SSH), so it can't tell whether mTalk is open. Run it on the Mac itself, or quit mTalk there and rerun with MTALK_ALLOW_NO_DESKTOP_SESSION=1." >&2
    exit 1
  fi
  DESKTOP_VISIBLE=0
fi
STAGE_DIR="$(mktemp -d "$(dirname "$APP_PATH")/.mtalk-update.XXXXXX")"
# Avoid .app names inside /Applications so LaunchServices never registers transient copies.
STAGED_APP="$STAGE_DIR/staged"
OLD_APP="$STAGE_DIR/previous"
# Copy and clear quarantine before interrupting the running app.
ditto "$SOURCE_APP" "$STAGED_APP"
xattr -cr "$STAGED_APP"
GUI_PID="$(mtalk_gui_pid com.markwai.mtalk)"
if [ -n "$GUI_PID" ] && [ "$GUI_PID" != 0 ]; then
  WAS_RUNNING=1
  mtalk_log "==> Quitting mTalk (pid $GUI_PID)..."
  osascript -e 'ignoring application responses' -e 'tell application id "com.markwai.mtalk" to quit' -e 'end ignoring' >/dev/null 2>&1 || true
  i=0
  while kill -0 "$GUI_PID" 2>/dev/null && [ "$i" -lt 80 ]; do
    sleep 0.25
    i=$((i + 1))
  done
  if kill -0 "$GUI_PID" 2>/dev/null; then
    mtalk_log "==> mTalk (pid $GUI_PID) still running after 20s; sending SIGKILL..."
    kill -KILL "$GUI_PID" 2>/dev/null || true
    k=0
    while kill -0 "$GUI_PID" 2>/dev/null && [ "$k" -lt 12 ]; do
      sleep 0.25
      k=$((k + 1))
    done
  fi
  ls_i=0
  while [ "$(mtalk_gui_pid com.markwai.mtalk)" = "$GUI_PID" ] && [ "$ls_i" -lt 40 ]; do
    sleep 0.25
    ls_i=$((ls_i + 1))
  done
  if [ "$(mtalk_gui_pid com.markwai.mtalk)" = "$GUI_PID" ]; then
    mtalk_log "==> LaunchServices still listed pid $GUI_PID after 10s; continuing."
  fi
fi
mtalk_log "==> Installing $APP_PATH..."
if [ -e "$APP_PATH" ]; then mv "$APP_PATH" "$OLD_APP"; fi
mv "$STAGED_APP" "$APP_PATH"
INSTALLED=1
rm -rf "$OLD_APP" || true
rm -rf "$STAGE_DIR" || true
STAGE_DIR=""
if [ -n "$UPDATE_TMP_DIR" ]; then
  rm -rf "$UPDATE_TMP_DIR" || true
  UPDATE_TMP_DIR=""
fi
# Refresh LaunchServices synchronously so open launches the new bundle inode rather than a stale deleted one.
mtalk_refresh_ls "$APP_PATH"
SERVICE_RESTART_FAILED=0
SERVICE="gui/$(id -u)/com.markwai.mtalk.service"
if launchctl print "$SERVICE" >/dev/null 2>&1; then
  mtalk_log "==> Restarting the background service..."
  launchctl kickstart -k "$SERVICE" || SERVICE_RESTART_FAILED=1
fi
REOPEN_FAILED=0
if [ "$REOPEN" = always ] || { [ "$REOPEN" = if-running ] && [ "$WAS_RUNNING" -eq 1 ]; }; then
  if ! mtalk_reopen "$GUI_PID"; then
    mtalk_log "Couldn't reopen mTalk; open it from Applications." >&2
    REOPEN_FAILED=1
  fi
fi
if [ "$SERVICE_RESTART_FAILED" -ne 0 ]; then
  mtalk_log "mTalk updated, but the background service could not restart." >&2
  exit 1
fi
if [ "$REOPEN_FAILED" -ne 0 ]; then
  exit 1
fi
mtalk_log "==> Updated $APP_PATH."
# --- end mTalk app swap ---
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
      headers: { "User-Agent": "mTalk-Updater" },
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

export interface MtalkUpdateServiceShape {
  readonly check: (tag?: string) => Effect.Effect<MtalkUpdateCheckResult, MtalkRemoteError>;
  readonly apply: (
    input: MtalkUpdateApplyInput,
    options?: { readonly reopen?: "always" | "if-running"; readonly wait?: boolean },
  ) => Effect.Effect<MtalkUpdateApplyResult, MtalkRemoteError>;
  readonly getLog: () => Effect.Effect<MtalkUpdateLogResult, MtalkRemoteError>;
}

export class MtalkUpdateService extends Context.Service<
  MtalkUpdateService,
  MtalkUpdateServiceShape
>()("t3/mtalk/remote/MtalkUpdateService") {}

function make(logsDir?: string): MtalkUpdateServiceShape {
  // Capture the running bundle's stamp once at boot so a disk swap cannot fool an un-restarted server.
  const bootBuildInfo = readBundledBuildInfo();
  const swapLogPath = defaultSwapLogPath(logsDir);
  let activeSwapLogPath = swapLogPath;
  let activeUpdate: { tag: string; expiresAt: number | null } | null = null;

  const currentBuildInfo = (): BundledMtalkBuildInfo => ({
    ...bootBuildInfo,
    canSelfUpdate: canSelfUpdateMacApp(bootBuildInfo.platform),
  });

  const toPublicBuildInfo = (info: BundledMtalkBuildInfo): MtalkBuildInfo => ({
    releaseTag: info.releaseTag,
    commit: info.commit,
    builtAt: info.builtAt,
    releaseRepo: info.releaseRepo,
    arch: info.arch,
    platform: info.platform,
    canSelfUpdate: info.canSelfUpdate,
  });

  const check: MtalkUpdateServiceShape["check"] = Effect.fn("MtalkUpdateService.check")(
    function* (tag) {
      const current = currentBuildInfo();
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      const release = yield* Effect.tryPromise({
        try: (signal) => fetchGitHubRelease(current.releaseRepo, tag, fetch, signal),
        catch: (cause) =>
          new MtalkRemoteError({
            message: cause instanceof Error ? cause.message : String(cause),
          }),
      });
      return buildUpdateCheckResult(current, release, checkedAt);
    },
  );

  const getLog: MtalkUpdateServiceShape["getLog"] = Effect.fn("MtalkUpdateService.getLog")(
    function* () {
      return yield* Effect.sync(() =>
        readSwapLogSnapshot(activeSwapLogPath, toPublicBuildInfo(currentBuildInfo())),
      );
    },
  );

  const apply: MtalkUpdateServiceShape["apply"] = Effect.fn("MtalkUpdateService.apply")(
    function* (input, options) {
      const current = currentBuildInfo();
      if (!current.canSelfUpdate) {
        return yield* new MtalkRemoteError({
          message:
            "In-app self-update is only available for macOS /Applications/mTalk.app installations.",
        });
      }
      const desktopOk = yield* Effect.tryPromise({
        try: (signal) => checkMacDesktopSession(signal),
        catch: () => new MtalkRemoteError({ message: NO_DESKTOP_SESSION_MESSAGE }),
      });
      if (!desktopOk) {
        return yield* new MtalkRemoteError({ message: NO_DESKTOP_SESSION_MESSAGE });
      }
      const nowMs = yield* Clock.currentTimeMillis;
      if (
        activeUpdate !== null &&
        activeUpdate.expiresAt !== null &&
        nowMs >= activeUpdate.expiresAt
      ) {
        activeUpdate = null;
      }
      if (activeUpdate !== null) {
        return yield* new MtalkRemoteError({
          message: `An update to ${activeUpdate.tag} is already in progress on this Mac.`,
        });
      }
      activeUpdate = { tag: input.tag ?? "latest", expiresAt: null };

      let keepLockForRestart = false;
      let preparedTmpDir: string | null = null;
      return yield* Effect.gen(function* () {
        const release = yield* Effect.tryPromise({
          try: (signal) => fetchGitHubRelease(current.releaseRepo, input.tag, fetch, signal),
          catch: (cause) =>
            new MtalkRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
        const checkedAt = DateTime.formatIso(yield* DateTime.now);
        const checkResult = buildUpdateCheckResult(current, release, checkedAt);
        if (!checkResult.latestTag || !checkResult.assetUrl || !checkResult.checksumsUrl) {
          return yield* new MtalkRemoteError({
            message: `Release does not contain mTalk-darwin-${current.arch}.tar.gz and SHA256SUMS.`,
          });
        }

        const archiveName = `mTalk-darwin-${current.arch}.tar.gz`;
        const targetTag = checkResult.latestTag;
        if (
          input.tag === undefined &&
          isReleaseOlderThanBuild({
            current,
            targetTag,
            targetPublishedAt: checkResult.latestPublishedAt,
          })
        ) {
          return yield* new MtalkRemoteError({
            message: `${targetTag} is older than the installed build (${current.releaseTag ?? "local build"}).`,
          });
        }
        if (activeUpdate) activeUpdate.tag = targetTag;

        const prepared = yield* Effect.tryPromise({
          try: async (signal) => {
            const tmpDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mtalk-update-"));
            try {
              let checksumsText: string;
              try {
                const checksumsResp = await fetch(checkResult.checksumsUrl!, {
                  headers: { "User-Agent": "mTalk-Updater" },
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
              const extractedApp = NodePath.join(tmpDir, "mTalk.app");
              if (!NodeFS.existsSync(NodePath.join(extractedApp, "Contents", "MacOS", "mTalk"))) {
                throw new Error("Downloaded archive did not contain a valid mTalk.app bundle.");
              }
              return { tmpDir, extractedApp };
            } catch (err) {
              NodeFS.rmSync(tmpDir, { recursive: true, force: true });
              throw err;
            }
          },
          catch: (cause) =>
            new MtalkRemoteError({
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        });
        preparedTmpDir = prepared.tmpDir;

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
                  reopen: options?.reopen ?? "always",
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
                new MtalkRemoteError({
                  message: cause instanceof Error ? cause.message : String(cause),
                }),
            });
            preparedTmpDir = null;
            if (!options?.wait) {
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
                  new MtalkRemoteError({
                    message: cause instanceof Error ? cause.message : String(cause),
                  }),
              }),
            );
            if (code !== 0) {
              return yield* new MtalkRemoteError({
                message: `The update to ${targetTag} did not finish cleanly:\n${readLogTail(resolvedLogPath)}\nFull log: ${resolvedLogPath}`,
              });
            }
          }),
        );

        return {
          started: true,
          targetTag,
          message: options?.wait
            ? `Updated /Applications/mTalk.app to ${targetTag}.`
            : `Verified ${targetTag}. Restarting mTalk to install update...`,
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

  return MtalkUpdateService.of({ check, apply, getLog });
}

export const layer = Layer.effect(
  MtalkUpdateService,
  Effect.gen(function* () {
    const serverConfig = yield* Effect.serviceOption(ServerConfig);
    return make(Option.isSome(serverConfig) ? serverConfig.value.logsDir : undefined);
  }),
);
