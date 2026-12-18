// oxlint-disable effecttsgo/node-builtin-import -- The data folder is chosen before any Effect runtime or config exists.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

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

/** A data folder named in the environment, by the current variable or the one older setups export. */
export function configuredProductHome(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  return env[HOME_ENV]?.trim() || env[LEGACY_HOME_ENV]?.trim() || undefined;
}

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
