import {
  DEFAULT_SERVER_SETTINGS,
  KeybindingsConfig,
  MtalkConfigError,
  MtalkProfileConfigureInput,
  ServerSettings,
  ServerSettingsPatch,
  type MtalkConfigScope,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Path from "effect/Path";
import { configJson } from "./json.ts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../config.ts";
import * as Settings from "../../serverSettings.ts";
import * as Profile from "../remote/FleetProfileService.ts";
import { redactMcpServerSecrets } from "../../mcpServerSecrets.ts";
import { ResolvedKeybindingFromConfig } from "../../keybindings.ts";
import { mapSettingsSecrets, SECRET_REDACTED } from "../../settingsSecrets.ts";
import { at, hasPath, record, replace } from "./safety.ts";

const decodeKeybindingsJson = Schema.decodeEffect(Schema.fromJsonString(KeybindingsConfig));
const encodeSettings = Schema.encodeEffect(ServerSettings);
const decodeResolvedKeybindings = Schema.decodeUnknownEffect(
  Schema.Array(ResolvedKeybindingFromConfig),
);
const decodeKeybindings = Schema.decodeUnknownEffect(KeybindingsConfig);
const decodeProfile = Schema.decodeUnknownEffect(MtalkProfileConfigureInput);
const decodeSettings = Schema.decodeUnknownEffect(ServerSettings);
const decodePatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const encodePatch = Schema.encodeEffect(ServerSettingsPatch);
const decodeTypedPatch = Schema.decodeEffect(ServerSettingsPatch);

export class ConfigBackend extends Context.Service<
  ConfigBackend,
  {
    readonly read: (scope: MtalkConfigScope) => Effect.Effect<unknown, MtalkConfigError>;
    readonly validate: (
      scope: MtalkConfigScope,
      path: string,
      value: unknown,
    ) => Effect.Effect<unknown, MtalkConfigError>;
    readonly write: (
      scope: MtalkConfigScope,
      path: string,
      value: unknown,
    ) => Effect.Effect<void, MtalkConfigError>;
  }
>()("t3/mtalk/app/ConfigBackend") {}

const storageError = (cause: unknown) =>
  new MtalkConfigError({
    code: "storage",
    message: "Could not read or save this config. Check Settings and retry.",
    cause,
  });
const invalid = (cause: unknown) =>
  new MtalkConfigError({
    code: "invalid",
    message: "Config does not match the running version's schema. Use mtalk_config_schema.",
    cause,
  });

export const layer = Layer.effect(
  ConfigBackend,
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const profile = yield* Profile.FleetProfileService;
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const read = Effect.fn("MtalkConfigService.backendRead")(function* (scope: MtalkConfigScope) {
      if (scope === "keybindings") {
        if (!(yield* fs.exists(config.keybindingsConfigPath).pipe(Effect.mapError(storageError))))
          return [];
        const text = yield* fs
          .readFileString(config.keybindingsConfigPath)
          .pipe(Effect.mapError(storageError));
        return yield* decodeKeybindingsJson(text).pipe(Effect.mapError(invalid));
      }
      if (scope === "fleetProfile") {
        const state = yield* profile.status().pipe(Effect.mapError(storageError));
        return {
          githubClientId: state.githubClientId,
          githubAppSlug: state.githubAppSlug,
          configRepoFullName: state.configRepo?.fullName ?? null,
          requireDeviceApproval: state.requireDeviceApproval,
        };
      }
      const state = yield* settings.getSettings.pipe(Effect.mapError(storageError));
      const safe = mapSettingsSecrets(state, (secret) => ({
        value: secret.sensitive && secret.value ? SECRET_REDACTED : secret.value,
        redacted: secret.redacted,
      }));
      const encoded = yield* encodeSettings(redactMcpServerSecrets(safe)).pipe(
        Effect.mapError(storageError),
      );
      return scope === "mcpServers" ? encoded.mcpServers : encoded;
    });
    const validate = Effect.fn("MtalkConfigService.backendValidate")(function* (
      scope: MtalkConfigScope,
      path: string,
      value: unknown,
    ) {
      const candidate = replace(yield* read(scope), path, value);
      if (scope === "keybindings") {
        yield* decodeResolvedKeybindings(candidate).pipe(Effect.mapError(invalid));
        return yield* decodeKeybindings(candidate).pipe(Effect.mapError(invalid));
      }
      if (scope === "fleetProfile") {
        const decoded = yield* decodeProfile(candidate, {
          onExcessProperty: "error",
        }).pipe(Effect.mapError(invalid));
        const state = yield* profile.status().pipe(Effect.mapError(storageError));
        if (
          decoded.configRepoFullName &&
          !state.availableRepos.some((repo) => repo.fullName === decoded.configRepoFullName)
        )
          return yield* new MtalkConfigError({
            code: "invalid",
            message: "Choose a config repository available in Settings → Fleet.",
          });
        const normalized = {
          ...decoded,
          githubClientId: decoded.githubClientId?.trim() || null,
          githubAppSlug: decoded.githubAppSlug?.trim() || null,
        };
        return path ? (hasPath(normalized, path) ? at(normalized, path) : undefined) : normalized;
      }
      if (scope === "serverSettings" && !path) {
        yield* decodeSettings(candidate).pipe(Effect.mapError(invalid));
        return candidate;
      }
      const patch =
        scope === "mcpServers"
          ? { mcpServers: candidate }
          : path
            ? { [path.split(".")[0]!]: at(candidate, path.split(".")[0]!) }
            : value;
      const decoded = yield* decodePatch(patch, {
        onExcessProperty: "error",
      }).pipe(Effect.mapError(invalid));
      let plaintext = false;
      mapSettingsSecrets({ ...DEFAULT_SERVER_SETTINGS, ...decoded } as ServerSettings, (secret) => {
        if (secret.sensitive && secret.value && secret.value !== SECRET_REDACTED) plaintext = true;
        return { value: secret.value, redacted: secret.redacted };
      });
      if (plaintext)
        return yield* new MtalkConfigError({
          code: "secret",
          message:
            "Plaintext secrets are refused. Use request_secret and a secret reference in Settings.",
        });
      const encoded = yield* encodePatch(decoded).pipe(Effect.mapError(invalid));
      const normalized = scope === "mcpServers" ? encoded.mcpServers : encoded;
      return path ? (hasPath(normalized, path) ? at(normalized, path) : undefined) : normalized;
    });
    const write = Effect.fn("MtalkConfigService.backendWrite")(function* (
      scope: MtalkConfigScope,
      path: string,
      value: unknown,
    ) {
      const current = yield* read(scope);
      const next = replace(current, path, value);
      if (scope === "keybindings") {
        yield* writeFileStringAtomically({
          filePath: config.keybindingsConfigPath,
          contents: yield* configJson(next),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, paths),
          Effect.provideService(HostProcess.Platform, platform),
          Effect.mapError(storageError),
        );
        return;
      }
      if (scope === "fleetProfile") {
        yield* profile
          .configure(
            yield* decodeProfile(
              path ? { [path.split(".")[0]!]: at(next, path.split(".")[0]!) } : next,
            ).pipe(Effect.mapError(invalid)),
          )
          .pipe(Effect.mapError(storageError));
        return;
      }
      const top = path.split(".")[0]!;
      const patch =
        scope === "mcpServers"
          ? { mcpServers: next }
          : path
            ? { [top]: at(next, top) }
            : record(value);
      // Record patches use null tombstones; merely omitting a removed entry keeps it in Settings.
      for (const key of ["mcpServers", "projectSettingsOverrides"]) {
        if (!(key in patch)) continue;
        const oldMap = scope === "mcpServers" ? record(current) : record(record(current)[key]);
        const newMap = record(patch[key]);
        patch[key] = {
          ...Object.fromEntries(
            Object.keys(oldMap)
              .filter((name) => !(name in newMap))
              .map((name) => [name, null]),
          ),
          ...newMap,
        };
      }
      yield* settings
        .updateSettings(yield* decodeTypedPatch(patch).pipe(Effect.mapError(invalid)))
        .pipe(Effect.mapError(storageError));
    });
    return ConfigBackend.of({ read, validate, write });
  }),
);
