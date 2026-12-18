// oxlint-disable effecttsgo/node-builtin-import -- Shared sync/async filesystem overlay layout helper used across scripts, desktop, and server.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { LEGACY_LAUNCHD_LABEL } from "../legacyIdentity.ts";
import { LAUNCHD_LABEL } from "../productIdentity.ts";
import { PRODUCT_HOME_ENV_NAMES } from "../productHome.ts";

export const MTALK_OVERLAY_ROOT_DIRNAME = "overlays";
export const MTALK_OVERLAY_CURRENT_LINK = "current";
export const MTALK_OVERLAY_META_FILE = "overlay-meta.json";
export const MTALK_OVERLAY_REQUEST_FILE = "request.json";
export const MTALK_OVERLAY_TRIAL_FILE = "trial.json";
export const MTALK_OVERLAY_STATUS_FILE = "status.json";
export const MTALK_OVERLAY_FAILED_FILE = "failed.json";
export const MTALK_OVERLAY_SUPERVISOR_FILE = "supervisor.json";
export const MTALK_OVERLAY_DB_BACKUP_DIRNAME = "db-backup";
export const MTALK_OVERLAY_TRIAL_SIGNALS_DIRNAME = "trial-signals";

export const MTALK_OVERLAY_PACKAGED_ASAR_ENV = "MTALK_PACKAGED_ASAR_ROOT";
export const MTALK_OVERLAY_ROOT_ENV = "MTALK_OVERLAY_ROOT";
export const MTALK_OVERLAY_BUILD_INFO_ENV = "MTALK_OVERLAY_BUILD_INFO";
export const MTALK_OVERLAY_TRIAL_DIR_ENV = "MTALK_OVERLAY_TRIAL_DIR";
export const MTALK_OVERLAY_TRIAL_ID_ENV = "MTALK_OVERLAY_TRIAL_ID";
export const MTALK_OVERLAY_SHELL_BUILD_ID_ENV = "MTALK_SHELL_BUILD_ID";
export const MTALK_OVERLAY_SUPERVISED_ENV = "MTALK_OVERLAY_SUPERVISED";
export const MTALK_OVERLAY_SUPERVISOR_PID_ENV = "MTALK_OVERLAY_SUPERVISOR_PID";

/**
 * Every live SQLite database under `~/.velo/userdata` that must be snapshotted and restored
 * atomically across an overlay backend trial. `server-owner.sqlite` is deliberately excluded.
 */
export const MTALK_TRIAL_DB_FILES = [
  "statev2.sqlite",
  "fleet-index.sqlite",
  "workstreams.sqlite",
  "mtalk-app.sqlite",
] as const;

export interface MtalkShellBuildStamp {
  readonly releaseTag: string | null;
  readonly commit: string | null;
  readonly builtAt: string | null;
  readonly releaseRepo?: string;
  readonly arch?: string;
  readonly githubClientId?: string;
  readonly shellCompatHash?: string | null;
  readonly nativeRuntimeHash?: string | null;
  readonly shellBuildId?: string | null;
  readonly appCodeBuildId?: string | null;
}

export interface MtalkOverlayGenerationMeta {
  readonly schemaVersion: 1;
  readonly generationId: string;
  readonly releaseTag: string;
  readonly commit: string;
  readonly builtAt: string;
  readonly appCodeBuildId: string;
  readonly shellBuildId: string;
  readonly shellCompatHash: string;
  readonly nativeRuntimeHash: string;
  readonly source: "release" | "local";
  /** Hashed `client/assets/*` filenames owned by this build (excluding predecessor hardlinks). */
  readonly ownAssets?: ReadonlyArray<string>;
}

export interface MtalkOverlayRequest {
  readonly schemaVersion: 1;
  readonly requestId: string;
  readonly action: "activate" | "revert";
  readonly generationId?: string;
  readonly releaseTag?: string;
  readonly force?: boolean;
  readonly requestedAt: string;
}

export interface MtalkOverlaySupervisorRecord {
  readonly schemaVersion: 1;
  readonly pid: number;
  readonly startedAt: string;
}

export interface MtalkOverlayTrialRecord {
  readonly schemaVersion: 1;
  readonly trialId: string;
  readonly requestId: string;
  readonly candidateId: string;
  readonly previousId: string | null;
  readonly releaseTag: string;
  readonly startedAt: string;
  /** Written durably only after `current` is swapped AND the candidate acks `committed`. */
  readonly committedAt?: string;
}

export interface MtalkOverlayStatus {
  readonly schemaVersion: 1;
  readonly requestId: string;
  readonly action: "activate" | "revert";
  readonly state: "pending" | "running" | "succeeded" | "rolled-back" | "failed";
  readonly generationId: string | null;
  readonly releaseTag: string | null;
  readonly message: string;
  readonly updatedAt: string;
}

export interface MtalkOverlayFailedRecord {
  readonly schemaVersion: 1;
  readonly failed: Readonly<Record<string, { readonly reason: string; readonly failedAt: string }>>;
}

export function computeShellBuildId(stamp: {
  readonly commit: string | null;
  readonly builtAt: string | null;
  readonly shellCompatHash?: string | null;
  readonly nativeRuntimeHash?: string | null;
  readonly shellBuildId?: string | null;
}): string | null {
  if (typeof stamp.shellBuildId === "string" && /^[a-f0-9]{12,64}$/i.test(stamp.shellBuildId)) {
    return stamp.shellBuildId.toLowerCase();
  }
  const compat = stamp.shellCompatHash?.trim() ?? "";
  const native = stamp.nativeRuntimeHash?.trim() ?? "";
  if (!compat || !native) return null;
  const payload = [stamp.commit ?? "", stamp.builtAt ?? "", compat, native].join("|");
  return NodeCrypto.createHash("sha256").update(payload).digest("hex").slice(0, 16);
}

export function sanitizeOverlayGenerationId(raw: string): string {
  const cleaned = raw
    .trim()
    .replaceAll(/[^a-zA-Z0-9._-]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 96) : "gen";
}

export function isValidOverlayGenerationId(raw: string): boolean {
  if (!raw || raw === "." || raw === ".." || raw.includes("/") || raw.includes("\\")) {
    return false;
  }
  return raw === sanitizeOverlayGenerationId(raw);
}

export function isValidOverlayTrialId(raw: string): boolean {
  if (
    !raw ||
    raw.length > 96 ||
    raw === "." ||
    raw === ".." ||
    raw.includes("..") ||
    raw.includes("/") ||
    raw.includes("\\")
  ) {
    return false;
  }
  return /^[a-zA-Z0-9._-]+$/.test(raw);
}

export function overlayBaseGenerationId(meta: {
  readonly releaseTag: string;
  readonly appCodeBuildId: string;
}): string {
  return sanitizeOverlayGenerationId(`${meta.releaseTag}-${meta.appCodeBuildId.slice(0, 12)}`);
}

function unescapeXmlEntities(value: string): string {
  return value
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
}

export const MTALK_LAUNCHD_SERVICE_LABEL = LAUNCHD_LABEL;

const servicePlistBaseDirMatches = (plistPath: string, baseDir: string): boolean => {
  if (!NodeFS.existsSync(plistPath)) return false;
  try {
    const plistText = NodeFS.readFileSync(plistPath, "utf8");
    const resolveReal = (target: string) => {
      try {
        return NodeFS.realpathSync(target);
      } catch {
        return NodePath.resolve(target);
      }
    };
    // The first of these the plist sets is the folder the service serves, as the server reads them.
    for (const name of PRODUCT_HOME_ENV_NAMES) {
      const match = new RegExp(`<key>${name}</key>\\s*<string>([^<]+)</string>`).exec(plistText);
      if (match?.[1]) {
        return resolveReal(unescapeXmlEntities(match[1].trim())) === resolveReal(baseDir);
      }
    }
    return true;
  } catch {
    return false;
  }
};

export function isLaunchdServiceManagedHome(
  baseDir: string,
  homeDir: string = NodeOS.homedir(),
): boolean {
  if (process.env.T3_BOOT_SERVICE_UNIT?.trim()) return true;
  // A launch agent still registered under the former label owns its home until it is re-registered.
  return [MTALK_LAUNCHD_SERVICE_LABEL, LEGACY_LAUNCHD_LABEL].some((label) =>
    servicePlistBaseDirMatches(
      NodePath.join(homeDir, "Library", "LaunchAgents", `${label}.plist`),
      baseDir,
    ),
  );
}

/**
 * Returns true only when `shellDir/db-backup` actually holds a trial manifest or at least one
 * per-database backup entry under `<dbName>/runtime/db-backup/`. Empty directory scaffolds left
 * behind after cleanup return false.
 */
export function hasOverlayDatabaseBackupsSync(shellDir: string): boolean {
  const backupRoot = NodePath.join(shellDir, MTALK_OVERLAY_DB_BACKUP_DIRNAME);
  if (!NodeFS.existsSync(backupRoot)) return false;
  let rootEntries: Array<NodeFS.Dirent>;
  try {
    rootEntries = NodeFS.readdirSync(backupRoot, { withFileTypes: true });
  } catch {
    return true;
  }
  for (const entry of rootEntries) {
    if (entry.isFile() && entry.name.startsWith("manifest-") && entry.name.endsWith(".json")) {
      return true;
    }
    if (!entry.isDirectory()) continue;
    const perDbBackupsDir = NodePath.join(backupRoot, entry.name, "runtime", "db-backup");
    if (!NodeFS.existsSync(perDbBackupsDir)) continue;
    try {
      if (NodeFS.readdirSync(perDbBackupsDir).length > 0) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

export function overlayShellRoot(baseDir: string, shellBuildId: string): string {
  return NodePath.join(baseDir, MTALK_OVERLAY_ROOT_DIRNAME, shellBuildId);
}

export function overlayGenerationDir(
  baseDir: string,
  shellBuildId: string,
  generationId: string,
): string {
  return NodePath.join(overlayShellRoot(baseDir, shellBuildId), `gen-${generationId}`);
}

export function overlayCurrentLinkPath(baseDir: string, shellBuildId: string): string {
  return NodePath.join(overlayShellRoot(baseDir, shellBuildId), MTALK_OVERLAY_CURRENT_LINK);
}

export function overlayRequestPath(baseDir: string, shellBuildId: string): string {
  return NodePath.join(overlayShellRoot(baseDir, shellBuildId), MTALK_OVERLAY_REQUEST_FILE);
}

export function overlayTrialPath(baseDir: string, shellBuildId: string): string {
  return NodePath.join(overlayShellRoot(baseDir, shellBuildId), MTALK_OVERLAY_TRIAL_FILE);
}

export function overlayStatusPath(baseDir: string, shellBuildId: string): string {
  return NodePath.join(overlayShellRoot(baseDir, shellBuildId), MTALK_OVERLAY_STATUS_FILE);
}

export function overlayFailedPath(baseDir: string, shellBuildId: string): string {
  return NodePath.join(overlayShellRoot(baseDir, shellBuildId), MTALK_OVERLAY_FAILED_FILE);
}

export function overlaySupervisorPath(baseDir: string, shellBuildId: string): string {
  return NodePath.join(overlayShellRoot(baseDir, shellBuildId), MTALK_OVERLAY_SUPERVISOR_FILE);
}

export function isOverlaySupervisorAliveSync(baseDir: string, shellBuildId: string): boolean {
  const record = readJsonFileSync<MtalkOverlaySupervisorRecord>(
    overlaySupervisorPath(baseDir, shellBuildId),
  );
  if (!record || record.schemaVersion !== 1 || !Number.isInteger(record.pid) || record.pid <= 0) {
    return false;
  }
  try {
    process.kill(record.pid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    return code === "EPERM";
  }
}

export function overlayDbBackupRoot(baseDir: string, shellBuildId: string): string {
  return NodePath.join(overlayShellRoot(baseDir, shellBuildId), MTALK_OVERLAY_DB_BACKUP_DIRNAME);
}

export function overlayTrialSignalsDir(baseDir: string, shellBuildId: string): string {
  return NodePath.join(
    overlayShellRoot(baseDir, shellBuildId),
    MTALK_OVERLAY_TRIAL_SIGNALS_DIRNAME,
  );
}

export function overlayTrialSignalPath(
  signalsDir: string,
  kind: "prepared" | "committed" | "acked" | "aborted",
  trialId: string,
): string {
  return NodePath.join(signalsDir, `${kind}-${trialId}.json`);
}

export function resolveTrialDatabasePaths(baseDir: string): ReadonlyArray<{
  readonly name: string;
  readonly dbPath: string;
}> {
  const userDataDir = NodePath.join(baseDir, "userdata");
  return MTALK_TRIAL_DB_FILES.map((name) => ({
    name,
    dbPath: NodePath.join(userDataDir, name),
  }));
}

export function readJsonFileSync<T>(filePath: string): T | null {
  try {
    return JSON.parse(NodeFS.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function readJsonFile<T>(filePath: string): Promise<T | null> {
  try {
    return JSON.parse(await NodeFSP.readFile(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export async function writeJsonFileAtomic(filePath: string, value: unknown): Promise<void> {
  const dir = NodePath.dirname(filePath);
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`;
  const data = `${JSON.stringify(value, null, 2)}\n`;
  const handle = await NodeFSP.open(tmpPath, "w", 0o600);
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await NodeFSP.rename(tmpPath, filePath);
}

export async function swapSymlinkAtomic(target: string, linkPath: string): Promise<void> {
  const dir = NodePath.dirname(linkPath);
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpLink = `${linkPath}.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`;
  await NodeFSP.symlink(target, tmpLink);
  try {
    await NodeFSP.rename(tmpLink, linkPath);
  } catch (error) {
    await NodeFSP.rm(tmpLink, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function readShellBuildStampSync(resourcesPath: string): MtalkShellBuildStamp | null {
  const raw = readJsonFileSync<Record<string, unknown>>(
    NodePath.join(resourcesPath, "mtalk-build-info.json"),
  );
  if (!raw || typeof raw !== "object") return null;
  const str = (key: string): string | null =>
    typeof raw[key] === "string" && raw[key].trim().length > 0 ? raw[key].trim() : null;
  return {
    releaseTag: str("releaseTag"),
    commit: str("commit"),
    builtAt: str("builtAt"),
    ...(str("releaseRepo") ? { releaseRepo: str("releaseRepo")! } : {}),
    ...(str("arch") ? { arch: str("arch")! } : {}),
    ...(str("githubClientId") ? { githubClientId: str("githubClientId")! } : {}),
    shellCompatHash: str("shellCompatHash"),
    nativeRuntimeHash: str("nativeRuntimeHash"),
    shellBuildId: str("shellBuildId"),
    appCodeBuildId: str("appCodeBuildId"),
  };
}

export interface ActiveOverlayResolution {
  readonly generationDir: string;
  readonly entryPath: string;
  readonly clientDir: string;
  readonly metaPath: string;
  readonly meta: MtalkOverlayGenerationMeta;
}

/**
 * Synchronously validates and resolves the active overlay for a given shell stamp.
 * Returns `null` when no valid, hash-compatible overlay is active (falling back to bundled).
 */
export function resolveActiveOverlaySync(input: {
  readonly baseDir: string;
  readonly shellStamp: MtalkShellBuildStamp | null;
}): ActiveOverlayResolution | null {
  const { baseDir, shellStamp } = input;
  if (!shellStamp) return null;
  const shellBuildId = computeShellBuildId(shellStamp);
  const shellCompatHash = shellStamp.shellCompatHash?.trim();
  const nativeRuntimeHash = shellStamp.nativeRuntimeHash?.trim();
  if (!shellBuildId || !shellCompatHash || !nativeRuntimeHash) return null;

  const shellRoot = overlayShellRoot(baseDir, shellBuildId);
  const linkPath = overlayCurrentLinkPath(baseDir, shellBuildId);
  let resolvedShellRoot: string;
  let resolvedGenDir: string;
  try {
    resolvedShellRoot = NodeFS.realpathSync(shellRoot);
    resolvedGenDir = NodeFS.realpathSync(linkPath);
  } catch {
    return null;
  }

  if (!resolvedGenDir.startsWith(`${resolvedShellRoot}${NodePath.sep}`)) {
    return null;
  }
  const metaPath = NodePath.join(resolvedGenDir, MTALK_OVERLAY_META_FILE);
  const meta = readJsonFileSync<MtalkOverlayGenerationMeta>(metaPath);
  if (
    !meta ||
    meta.schemaVersion !== 1 ||
    meta.shellBuildId !== shellBuildId ||
    meta.shellCompatHash !== shellCompatHash ||
    meta.nativeRuntimeHash !== nativeRuntimeHash
  ) {
    return null;
  }

  const entryPath = NodePath.join(resolvedGenDir, "bin.mjs");
  const clientDir = NodePath.join(resolvedGenDir, "client");
  const indexHtml = NodePath.join(clientDir, "index.html");
  if (!NodeFS.existsSync(entryPath) || !NodeFS.existsSync(indexHtml)) {
    return null;
  }

  return {
    generationDir: resolvedGenDir,
    entryPath,
    clientDir,
    metaPath,
    meta,
  };
}
