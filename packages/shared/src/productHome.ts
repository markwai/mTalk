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

/**
 * The variables that name a data folder, the one that wins first: the current name, the one an
 * older shell profile exports, then upstream's, which launchers and service units still set.
 */
export const PRODUCT_HOME_ENV_NAMES = [HOME_ENV, LEGACY_HOME_ENV, "T3CODE_HOME"] as const;

/** A data folder named in the environment, by the first of `PRODUCT_HOME_ENV_NAMES` that is set. */
export function configuredProductHome(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  for (const name of PRODUCT_HOME_ENV_NAMES) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/** `configuredProductHome`, for code that reads its environment through an Effect `Config`. */
export const productHomeConfig: Config.Config<string | undefined> = Config.all(
  Object.fromEntries(
    PRODUCT_HOME_ENV_NAMES.map((name) => [
      name,
      Config.String(name).pipe(Config.option, Config.map(Option.getOrUndefined)),
    ]),
  ),
).pipe(Config.map(configuredProductHome));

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
