import { CommandId, MTALK_APP_PROJECT_ID, MTALK_APP_PROJECT_TITLE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as FleetProfile from "../remote/FleetProfileService.ts";
import { encodeJson } from "./json.ts";
import { generateWorkspace } from "./workspace.ts";

export const ensureReservedProject = Effect.fn("MtalkConfigService.ensureReservedProject")(
  function* () {
    const config = yield* ServerConfig.ServerConfig;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const profile = yield* FleetProfile.FleetProfileService;
    const projects = yield* ProjectService.ProjectService;
    const descriptor = yield* environment.getDescriptor;
    const fleet = yield* profile.status();
    const info = yield* generateWorkspace({
      stateDir: config.stateDir,
      machineId: descriptor.environmentId,
      label: descriptor.label ?? "This machine",
      version: descriptor.serverVersion,
      fleet: yield* encodeJson(
        fleet.environments.map((entry) => ({
          environmentId: entry.environmentId,
          label: entry.label,
        })),
      ),
    });
    const existing = yield* projects.getById(MTALK_APP_PROJECT_ID);
    if (Option.isNone(existing))
      yield* projects.create({
        commandId: CommandId.make("mtalk:app:ensure"),
        projectId: MTALK_APP_PROJECT_ID,
        title: MTALK_APP_PROJECT_TITLE,
        workspaceRoot: info.workspaceRoot,
      });
    else {
      const titleChanged = existing.value.title !== MTALK_APP_PROJECT_TITLE;
      const workspaceRootChanged = existing.value.workspaceRoot !== info.workspaceRoot;
      if (!titleChanged && !workspaceRootChanged) return info;
      yield* projects.update({
        commandId: CommandId.make(
          titleChanged
            ? `mtalk:app:reconcile-title:${MTALK_APP_PROJECT_TITLE}:${info.workspaceRoot}`
            : `mtalk:app:reconcile:${info.workspaceRoot}`,
        ),
        projectId: MTALK_APP_PROJECT_ID,
        ...(titleChanged ? { title: MTALK_APP_PROJECT_TITLE, allowReservedTitleUpdate: true } : {}),
        ...(workspaceRootChanged
          ? { workspaceRoot: info.workspaceRoot, allowReservedWorkspaceRoot: true }
          : {}),
      });
    }
    return info;
  },
);
export const layer = Layer.effectDiscard(
  ensureReservedProject().pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Failed to initialize Your Velo App reserved project", cause),
    ),
  ),
);
