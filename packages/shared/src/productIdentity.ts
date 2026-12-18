/**
 * The names a person sees, types or finds on disk. `scripts/velo/invariants.ts` checks them, and
 * `legacyIdentity.ts` holds what each one was called before the rename.
 */
import {
  LEGACY_HOME_DIRNAME,
  LEGACY_LINK_CLIENT_NAME_PREFIX,
  LEGACY_URL_SCHEME,
} from "./legacyIdentity.ts";

export const PRODUCT_NAME = "Velo";
export const HOME_DIRNAME = ".velo";
export const ENV_PREFIX = "VELO_";
export const HOME_ENV = "VELO_HOME";
export const CLI_NAME = "velo";
export const URL_SCHEME = "velo";
/**
 * Matches an app link's protocol on any channel (`velo:`, `velo-dev:`), and the former scheme, so
 * links and pairing codes handed out before the rename still open.
 */
export const APP_LINK_PROTOCOL = new RegExp(
  `^(?:${URL_SCHEME}|${LEGACY_URL_SCHEME})(?:-[a-z]+)?:$`,
);
export const MAC_BUNDLE_ID = "com.markwai.velo";
export const LAUNCHD_LABEL = "com.markwai.velo.service";
/** What a link's session is called in the peer's Connections, before this environment's label. */
export const LINK_CLIENT_NAME_PREFIX = "Velo · ";

/**
 * The machine a peer-link session label names, or null when the label is not one. A peer on a
 * build from before the rename still names its sessions with the former prefix.
 */
export function linkClientMachineName(label: string): string | null {
  for (const prefix of [LINK_CLIENT_NAME_PREFIX, LEGACY_LINK_CLIENT_NAME_PREFIX]) {
    if (label.startsWith(prefix)) return label.slice(prefix.length);
  }
  return null;
}

/** A link label as shown on screen: one recorded under the former prefix reads as the current one. */
export function displayLinkLabel(label: string): string {
  return label.startsWith(LEGACY_LINK_CLIENT_NAME_PREFIX)
    ? `${LINK_CLIENT_NAME_PREFIX}${label.slice(LEGACY_LINK_CLIENT_NAME_PREFIX.length)}`
    : label;
}
export const DEFAULT_CLONE_ROOT = "~/Velo";

/**
 * Which data folder a home directory uses. A machine set up before the rename keeps its data where
 * it is: moving it would break the worktree paths recorded in Git and in provider sessions. The
 * new folder wins once it holds data, so a stray empty one cannot hide an existing install.
 */
export function pickHomeDirname(exists: (relativePath: string) => boolean): string {
  if (!exists(LEGACY_HOME_DIRNAME)) return HOME_DIRNAME;
  return exists(`${HOME_DIRNAME}/userdata`) ? HOME_DIRNAME : LEGACY_HOME_DIRNAME;
}

/**
 * Which on-disk state file a data folder uses. Fresh installs always create `currentName`; an
 * existing install that already has `legacyName` keeps using it in place until `currentName` exists.
 */
export function pickStateFilename(
  exists: (filename: string) => boolean,
  currentName: string,
  legacyName: string,
): string {
  if (exists(currentName)) return currentName;
  return exists(legacyName) ? legacyName : currentName;
}
