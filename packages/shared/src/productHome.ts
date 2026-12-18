// oxlint-disable effecttsgo/node-builtin-import -- The data folder is chosen before any Effect runtime or config exists.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as Config from "effect/Config";
import * as Option from "effect/Option";

import { LEGACY_ENV_PREFIX, LEGACY_HOME_ENV } from "./legacyIdentity.ts";
import { ENV_PREFIX, HOME_ENV, pickHomeDirname } from "./productIdentity.ts";

/** The name of the data folder inside a home directory. */
export function productHomeDirname(homeDirectory: string): string {
  return pickHomeDirname((relativePath) =>
    NodeFS.existsSync(NodePath.join(homeDirectory, relativePath)),
  );
}

/** The data folder used when none is configured. */
export function defaultProductHome(homeDirectory: string = NodeOS.homedir()): string {
  return NodePath.join(homeDirectory, productHomeDirname(homeDirectory));
}

const UPSTREAM_HOME_ENV = "T3CODE_HOME";

/**
 * The variables that name a data folder, the one that wins first: the current name, the one an
 * older shell profile exports, then upstream's, which launchers and service units still set.
 */
export const PRODUCT_HOME_ENV_NAMES = [HOME_ENV, LEGACY_HOME_ENV, UPSTREAM_HOME_ENV] as const;

/** Where a path leads: through links where it, or else its parent, exists. */
const physicalPath = (path: string): string => {
  for (const [target, name] of [
    [path, ""],
    [NodePath.dirname(path), NodePath.basename(path)],
  ] as const) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(target), name);
    } catch {}
  }
  return path;
};

/**
 * Whether a folder is `~/.t3`, the data folder of upstream T3 Code, a separate install. A shell
 * set up for it exports `T3CODE_HOME` there, and this app must never read or write it as its own.
 */
export function isUpstreamProductHome(folder: string, homeDirectory: string): boolean {
  const expanded = /^~(?:$|[/\\])/.test(folder)
    ? NodePath.join(homeDirectory, folder.slice(1))
    : folder;
  return (
    physicalPath(NodePath.resolve(expanded)) ===
    physicalPath(NodePath.resolve(homeDirectory, ".t3"))
  );
}

/**
 * A data folder named in the environment, by the first of `PRODUCT_HOME_ENV_NAMES` that is set.
 * A `T3CODE_HOME` naming upstream's own `~/.t3` does not count.
 */
export function configuredProductHome(
  env: Readonly<Record<string, string | undefined>>,
  homeDirectory: string = env.HOME?.trim() || NodeOS.homedir(),
): string | undefined {
  for (const name of PRODUCT_HOME_ENV_NAMES) {
    const value = env[name]?.trim();
    if (!value) continue;
    if (name === UPSTREAM_HOME_ENV && isUpstreamProductHome(value, homeDirectory)) continue;
    return value;
  }
  return undefined;
}

const optionalConfigString = (name: string) =>
  Config.String(name).pipe(Config.option, Config.map(Option.getOrUndefined));

/** `configuredProductHome`, for code that reads its environment through an Effect `Config`. */
export const productHomeConfig: Config.Config<string | undefined> = Config.all({
  ...Object.fromEntries(PRODUCT_HOME_ENV_NAMES.map((name) => [name, optionalConfigString(name)])),
  HOME: optionalConfigString("HOME"),
}).pipe(Config.map((env) => configuredProductHome(env)));

/**
 * `configuredProductHome` for a POSIX shell: `velo_configured_home` prints the data folder the
 * environment names, or nothing. Launchers and scripts that cannot import this embed it.
 * Shell `${` is written `$\{`, since a template literal can't hold it.
 */
export const POSIX_CONFIGURED_HOME = String.raw`velo_physical_path() {
  case "$1" in "~"|"~/"*) set -- "$\{HOME:-}$\{1#?}" ;; esac
  if [ -d "$1" ] && (CDPATH= cd "$1" 2>/dev/null && pwd -P); then return 0; fi
  velo_parent=$(CDPATH= cd "$(dirname "$1")" 2>/dev/null && pwd -P) || { printf '%s' "$1"; return 0; }
  printf '%s/%s' "$\{velo_parent%/}" "$(basename "$1")"
}
# T3CODE_HOME naming ~/.t3, the data folder of upstream T3 Code (a separate install), does not count.
# Without HOME that can't be ruled out, so T3CODE_HOME is ignored then.
velo_configured_home() {
  if [ -n "$\{VELO_HOME:-}$\{MTALK_HOME:-}" ]; then printf '%s' "$\{VELO_HOME:-$MTALK_HOME}"; return 0; fi
  [ -n "$\{T3CODE_HOME:-}" ] && [ -n "$\{HOME:-}" ] || return 0
  [ "$(velo_physical_path "$T3CODE_HOME")" = "$(velo_physical_path "$\{HOME:-}/.t3")" ] || printf '%s' "$T3CODE_HOME"
}`.replaceAll("$\\{", "${");

/**
 * Reads `VELO_<name>`, falling back to the `MTALK_<name>` an older shell profile or env file sets.
 */
export function productEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): string | undefined {
  return (
    env[`${ENV_PREFIX}${name}`]?.trim() || env[`${LEGACY_ENV_PREFIX}${name}`]?.trim() || undefined
  );
}
