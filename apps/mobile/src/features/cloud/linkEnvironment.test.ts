import { vi } from "vite-plus/test";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Layer from "effect/Layer";
import { EnvironmentId } from "@t3tools/contracts";
import { RelayMobileClientId } from "@t3tools/contracts/relay";
import {
  EnvironmentSupervisor,
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { ManagedRelay } from "@t3tools/client-runtime/relay";
import { layerRemoteHttpClient, type RpcSession } from "@t3tools/client-runtime/rpc";
import { HttpClient } from "effect/http";

import * as MobileStorage from "../../persistence/mobile-storage";

import { linkEnvironmentToCloudWithPreference } from "./linkEnvironment";

vi.mock("expo-constants", () => ({
  default: {
    expoConfig: {
      extra: {
        relay: {
          url: "https://relay.example.test",
        },
      },
    },
  },
}));

vi.mock("expo-device", () => ({
  deviceType: 1,
  DeviceType: {
    UNKNOWN: 0,
    PHONE: 1,
    TABLET: 2,
    DESKTOP: 3,
    TV: 4,
  },
  osVersion: "18.4.1",
  modelName: "iPhone 15 Pro",
}));

vi.mock("react-native", () => ({
  Platform: {
    OS: "ios",
  },
}));

vi.mock("expo-secure-store", () => ({
  deleteItemAsync: vi.fn(),
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
}));

const savedConnection = {
  environmentId: EnvironmentId.make("env-1"),
  environmentLabel: "Desktop",
  pairingUrl: "https://desktop.example.test/",
  displayUrl: "https://desktop.example.test/",
  httpBaseUrl: "https://desktop.example.test/",
  wsBaseUrl: "wss://desktop.example.test/ws",
  bearerToken: "local-bearer",
};

const createProofMock = vi.fn(
  (input: { readonly method: string; readonly url: string; readonly accessToken?: string }) =>
    Effect.succeed(`dpop:${input.method}:${input.url}`),
);
const layerTestDpopSigner = Layer.succeed(
  ManagedRelay.ManagedRelayDpopSigner,
  ManagedRelay.ManagedRelayDpopSigner.of({
    thumbprint: Effect.succeed("client-proof-key-thumbprint"),
    createProof: (input) => createProofMock(input),
  }),
);

function layerCloudClient() {
  const layerHttpClient = layerRemoteHttpClient((input, init) => globalThis.fetch(input, init));
  return Layer.mergeAll(
    layerHttpClient,
    Layer.succeed(
      MobileStorage.MobileStorage,
      MobileStorage.MobileStorage.of({
        loadOrCreateAgentAwarenessDeviceId: Effect.succeed("device-1"),
        loadOrCreateAnalyticsDeviceId: Effect.succeed("analytics-device-1"),
        loadAgentAwarenessDeviceId: Effect.succeed("device-1"),
        loadAgentAwarenessRegistrationRecord: Effect.succeed(null),
        saveAgentAwarenessRegistrationRecord: () => Effect.void,
        clearAgentAwarenessRegistrationRecord: Effect.void,
        loadRecentThreadShortcuts: Effect.succeed([]),
        saveRecentThreadShortcuts: () => Effect.void,
      }),
    ),
    ManagedRelay.layer({
      relayUrl: "https://relay.example.test",
      clientId: RelayMobileClientId,
    }).pipe(Layer.provideMerge(layerTestDpopSigner), Layer.provide(layerHttpClient)),
  );
}

const withCloudServices = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | HttpClient.HttpClient
    | ManagedRelay.ManagedRelayClient
    | ManagedRelay.ManagedRelayDpopSigner
    | MobileStorage.MobileStorage
  >,
) => effect.pipe(Effect.provide(layerCloudClient()));

const linkedSupervisor = Effect.gen(function* () {
  const target = new PrimaryConnectionTarget({
    environmentId: savedConnection.environmentId,
    label: savedConnection.environmentLabel,
    httpBaseUrl: savedConnection.httpBaseUrl,
    wsBaseUrl: savedConnection.wsBaseUrl,
  });
  return EnvironmentSupervisor.EnvironmentSupervisor.of({
    target,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.none<RpcSession>()),
    prepared: yield* SubscriptionRef.make(
      Option.some<PreparedConnection>({
        environmentId: savedConnection.environmentId,
        label: savedConnection.environmentLabel,
        httpBaseUrl: savedConnection.httpBaseUrl,
        socketUrl: savedConnection.wsBaseUrl,
        httpAuthorization: { _tag: "Bearer", token: "local-bearer" },
        target,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  });
});

const linkPreparedEnvironment = (liveActivitiesEnabled: boolean) =>
  Effect.flatMap(linkedSupervisor, (supervisor) =>
    withCloudServices(
      linkEnvironmentToCloudWithPreference({
        clerkToken: "clerk-token",
        liveActivitiesEnabled,
      }).pipe(Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor)),
    ),
  );

describe("mobile cloud link environment client", () => {
  it.effect("rejects cloud linking without contacting a relay or persisting credentials", () =>
    Effect.gen(function* () {
      const fetchMock = vi.spyOn(globalThis, "fetch");
      try {
        const error = yield* linkPreparedEnvironment(false).pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "CloudEnvironmentLinkError",
          message: "Relay URL is not configured.",
        });
        expect(fetchMock).not.toHaveBeenCalled();
        expect(createProofMock).not.toHaveBeenCalled();
      } finally {
        fetchMock.mockRestore();
      }
    }),
  );
});
