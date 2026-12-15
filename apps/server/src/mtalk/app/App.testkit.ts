import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, type MtalkProfileStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../../config.ts";
import * as Settings from "../../serverSettings.ts";
import * as Profile from "../remote/FleetProfileService.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as Backend from "./ConfigBackend.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as Config from "./MtalkConfigService.ts";

const profileLayer = Layer.unwrap(
  Effect.gen(function* () {
    const state = yield* Ref.make<MtalkProfileStatus>({
      signedIn: false,
      githubClientId: null,
      githubAppSlug: null,
      ownerGithubId: null,
      ownerLogin: null,
      configRepo: null,
      availableRepos: [
        {
          owner: "acme",
          repo: "mtalk-config",
          fullName: "acme/mtalk-config",
          htmlUrl: "https://github.com/acme/mtalk-config",
          isPrivate: true,
        },
      ],
      requireDeviceApproval: true,
      lastSyncedAt: null,
      lastSyncError: null,
      localEnvironmentId: EnvironmentId.make("app-test-env"),
      environments: [],
    });
    return Layer.mock(Profile.FleetProfileService)({
      status: () => Ref.get(state),
      hubRoutingState: Effect.succeed({ policy: null, fleetConnected: false, writable: false }),
      hubRoutingChanges: Stream.empty,
      configure: (input) =>
        Ref.updateAndGet(state, (current) => ({
          ...current,
          ...input,
          configRepo:
            input.configRepoFullName === undefined
              ? current.configRepo
              : input.configRepoFullName === null
                ? null
                : (current.availableRepos.find(
                    (repo) => repo.fullName === input.configRepoFullName,
                  ) ?? current.configRepo),
        })),
    });
  }),
);
const appBase = Layer.mergeAll(
  ServerConfig.layerTest(process.cwd(), { prefix: "mtalk-app-test-" }),
  profileLayer,
).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
const appServices = Config.layer.pipe(Layer.provideMerge(Backend.layer));
export const appTestLayer = appServices.pipe(
  Layer.provideMerge(
    Layer.merge(ServerSecretStore.layer, Settings.ServerSettingsService.layerTest()),
  ),
  Layer.provideMerge(appBase),
);
export const persistentAppTestLayer = appServices.pipe(
  Layer.provideMerge(
    Settings.layer.pipe(
      Layer.provide(Layer.merge(ManagedPolicy.layerTest(), SqlitePersistence.layerMemory)),
    ),
  ),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(appBase),
);
