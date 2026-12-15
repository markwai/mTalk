import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId, type MtalkProfileStatus } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedPolicy from "../../policy/ManagedPolicy.ts";
import * as Settings from "../../serverSettings.ts";
import * as Profile from "../remote/FleetProfileService.ts";
import * as Backend from "./ConfigBackend.ts";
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
const realSettingsLayer = Settings.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
  Layer.provideMerge(
    Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "mtalk-app-test-" })),
  ),
);
export const appTestLayer = Config.layer.pipe(
  Layer.provideMerge(Backend.layer),
  Layer.provideMerge(
    Layer.mergeAll(realSettingsLayer, profileLayer).pipe(
      Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);
