/**
 * Names from when this product was called mTalk. Installs, links and peers from before the rename
 * still use them, so code that reads them keeps accepting them; nothing new is created under them.
 * This is the one source file that may spell the former name (`scripts/mtalk/brand.ts` skips it).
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
