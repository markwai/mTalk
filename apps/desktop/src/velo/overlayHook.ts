// oxlint-disable effecttsgo/node-builtin-import -- Preload injected via --require before Effect boots.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const asarRoot = process.env.MTALK_PACKAGED_ASAR_ROOT?.trim();
const overlayRootRaw = process.env.MTALK_OVERLAY_ROOT?.trim();

type ModuleInternal = typeof NodeModule & {
  _nodeModulePaths?: (from: string) => Array<string>;
  findPackageJSON?: (specifier: string | URL, base?: string | URL) => string | undefined;
  registerHooks?: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (specifier: string, context?: { parentURL?: string }) => unknown,
    ) => unknown;
  }) => unknown;
  syncBuiltinESMExports?: () => void;
};

const cjsRequire = NodeModule.createRequire(__filename);
const mod = cjsRequire("node:module") as ModuleInternal;
const cpMutable = cjsRequire("node:child_process") as Record<
  string,
  (...args: Array<unknown>) => unknown
>;

if (asarRoot && overlayRootRaw) {
  let overlayRoot: string;
  try {
    overlayRoot = NodeFS.realpathSync(overlayRootRaw);
  } catch {
    overlayRoot = NodePath.resolve(overlayRootRaw);
  }
  const asarNodeModules = NodePath.join(asarRoot, "node_modules");
  const asarPkgUrl = NodeURL.pathToFileURL(NodePath.join(asarRoot, "package.json")).href;
  const hookFile = __filename;

  const isInOverlay = (candidate: unknown): boolean => {
    if (!candidate) return false;
    let raw = String(candidate);
    if (raw.startsWith("file://")) {
      try {
        raw = NodeURL.fileURLToPath(raw);
      } catch {
        return false;
      }
    }
    try {
      const resolved = NodeFS.existsSync(raw) ? NodeFS.realpathSync(raw) : NodePath.resolve(raw);
      return resolved === overlayRoot || resolved.startsWith(`${overlayRoot}${NodePath.sep}`);
    } catch {
      const resolved = NodePath.resolve(raw);
      return resolved === overlayRoot || resolved.startsWith(`${overlayRoot}${NodePath.sep}`);
    }
  };

  if (typeof mod._nodeModulePaths === "function") {
    const origNodeModulePaths = mod._nodeModulePaths;
    mod._nodeModulePaths = function patchedNodeModulePaths(from: string) {
      const paths = origNodeModulePaths.call(this, from);
      if (isInOverlay(from)) {
        // Prioritize app.asar/node_modules ahead of ambient ancestors (e.g. ~/node_modules).
        return [asarNodeModules, ...paths.filter((entry) => entry !== asarNodeModules)];
      }
      return paths;
    };
  }

  const isBareSpecifier = (specifier: string | URL): boolean => {
    if (typeof specifier !== "string") return false;
    return (
      !specifier.startsWith(".") &&
      !specifier.startsWith("/") &&
      !specifier.startsWith("node:") &&
      !specifier.startsWith("file:")
    );
  };

  if (typeof mod.findPackageJSON === "function") {
    const origFindPkg = mod.findPackageJSON;
    mod.findPackageJSON = function patchedFindPackageJSON(
      specifier: string | URL,
      base?: string | URL,
    ) {
      if (base !== undefined && isInOverlay(base) && isBareSpecifier(specifier)) {
        try {
          const fromAsar = origFindPkg.call(this, specifier, asarPkgUrl);
          if (fromAsar !== undefined) return fromAsar;
        } catch (err) {
          const code =
            typeof err === "object" && err !== null && "code" in err
              ? (err as { code?: unknown }).code
              : undefined;
          if (code !== "ERR_MODULE_NOT_FOUND") {
            throw err;
          }
        }
      }
      try {
        const found = origFindPkg.call(this, specifier, base);
        if (found !== undefined) return found;
      } catch (err) {
        const code =
          typeof err === "object" && err !== null && "code" in err
            ? (err as { code?: unknown }).code
            : undefined;
        if (!(code === "ERR_MODULE_NOT_FOUND" && base !== undefined && isInOverlay(base))) {
          throw err;
        }
      }
      if (base !== undefined && isInOverlay(base)) {
        return origFindPkg.call(this, specifier, asarPkgUrl);
      }
      return undefined;
    };
  }

  if (typeof mod.registerHooks === "function") {
    mod.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (context.parentURL && isInOverlay(context.parentURL) && isBareSpecifier(specifier)) {
          try {
            return nextResolve(specifier, { ...context, parentURL: asarPkgUrl });
          } catch {
            // Fall through to ambient resolution if not present in app.asar.
          }
        }
        return nextResolve(specifier, context);
      },
    });
  }

  const selfExec = (() => {
    try {
      return NodeFS.realpathSync(process.execPath);
    } catch {
      return process.execPath;
    }
  })();

  const isSelfExec = (cmd: unknown): boolean => {
    if (typeof cmd !== "string" || cmd.length === 0) return false;
    if (cmd === process.execPath) return true;
    try {
      return NodeFS.realpathSync(cmd) === selfExec;
    } catch {
      return false;
    }
  };

  const runsAsNode = (options: unknown): boolean => {
    const env =
      typeof options === "object" && options !== null && "env" in options
        ? (options as { env?: NodeJS.ProcessEnv }).env
        : undefined;
    const effective = env ?? process.env;
    return effective.ELECTRON_RUN_AS_NODE === "1";
  };

  const injectPreload = (args: ReadonlyArray<string>): Array<string> => {
    const already = args.some(
      (arg, index) => (arg === "--require" || arg === "-r") && args[index + 1] === hookFile,
    );
    return already ? [...args] : ["--require", hookFile, ...args];
  };

  const origSpawn = cpMutable.spawn!;
  cpMutable.spawn = function patchedSpawn(command: unknown, args?: unknown, options?: unknown) {
    if (isSelfExec(command)) {
      if (Array.isArray(args)) {
        if (runsAsNode(options)) {
          return origSpawn.call(this, command, injectPreload(args as Array<string>), options);
        }
      } else if (args === undefined) {
        if (runsAsNode(options)) {
          return origSpawn.call(this, command, injectPreload([]), options);
        }
      } else if (runsAsNode(args)) {
        return origSpawn.call(this, command, injectPreload([]), args);
      }
    }
    return origSpawn.call(this, command, args, options);
  };

  const origSpawnSync = cpMutable.spawnSync!;
  cpMutable.spawnSync = function patchedSpawnSync(
    command: unknown,
    args?: unknown,
    options?: unknown,
  ) {
    if (isSelfExec(command)) {
      if (Array.isArray(args)) {
        if (runsAsNode(options)) {
          return origSpawnSync.call(this, command, injectPreload(args as Array<string>), options);
        }
      } else if (args === undefined) {
        if (runsAsNode(options)) {
          return origSpawnSync.call(this, command, injectPreload([]), options);
        }
      } else if (runsAsNode(args)) {
        return origSpawnSync.call(this, command, injectPreload([]), args);
      }
    }
    return origSpawnSync.call(this, command, args, options);
  };

  const origExecFile = cpMutable.execFile!;
  cpMutable.execFile = function patchedExecFile(
    file: unknown,
    args?: unknown,
    options?: unknown,
    callback?: unknown,
  ) {
    if (isSelfExec(file)) {
      if (Array.isArray(args)) {
        const effectiveOptions = typeof options === "function" ? undefined : options;
        if (runsAsNode(effectiveOptions)) {
          return origExecFile.call(
            this,
            file,
            injectPreload(args as Array<string>),
            options,
            callback,
          );
        }
      } else if (args === undefined) {
        const effectiveOptions = typeof options === "function" ? undefined : options;
        if (runsAsNode(effectiveOptions)) {
          return origExecFile.call(this, file, injectPreload([]), options, callback);
        }
      } else {
        const effectiveOptions = typeof args === "function" ? undefined : args;
        if (runsAsNode(effectiveOptions)) {
          return origExecFile.call(this, file, injectPreload([]), args, options);
        }
      }
    }
    return origExecFile.call(this, file, args, options, callback);
  };
  const customPromisify = NodeUtil.promisify.custom;
  const origExecFileCustom = (
    origExecFile as unknown as Record<symbol, ((...args: Array<unknown>) => unknown) | undefined>
  )[customPromisify];
  if (typeof origExecFileCustom === "function") {
    Object.defineProperty(cpMutable.execFile, customPromisify, {
      value: function patchedExecFilePromisify(file: unknown, args?: unknown, options?: unknown) {
        if (isSelfExec(file)) {
          if (Array.isArray(args)) {
            if (runsAsNode(options)) {
              return origExecFileCustom.call(
                this,
                file,
                injectPreload(args as Array<string>),
                options,
              );
            }
          } else if (args === undefined) {
            if (runsAsNode(options)) {
              return origExecFileCustom.call(this, file, injectPreload([]), options);
            }
          } else if (runsAsNode(args)) {
            return origExecFileCustom.call(this, file, injectPreload([]), args);
          }
        }
        return origExecFileCustom.call(this, file, args, options);
      },
      configurable: true,
      enumerable: false,
      writable: true,
    });
  }

  const origExecFileSync = cpMutable.execFileSync!;
  cpMutable.execFileSync = function patchedExecFileSync(
    file: unknown,
    args?: unknown,
    options?: unknown,
  ) {
    if (isSelfExec(file)) {
      if (Array.isArray(args)) {
        if (runsAsNode(options)) {
          return origExecFileSync.call(this, file, injectPreload(args as Array<string>), options);
        }
      } else if (args === undefined) {
        if (runsAsNode(options)) {
          return origExecFileSync.call(this, file, injectPreload([]), options);
        }
      } else if (runsAsNode(args)) {
        return origExecFileSync.call(this, file, injectPreload([]), args);
      }
    }
    return origExecFileSync.call(this, file, args, options);
  };

  if (typeof mod.syncBuiltinESMExports === "function") {
    mod.syncBuiltinESMExports();
  }
}
