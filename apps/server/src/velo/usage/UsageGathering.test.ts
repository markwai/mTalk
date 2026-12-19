import * as Stream from "effect/Stream";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  FleetError,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  UsageLimitSourceId,
  type FleetUsageReading,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../../usage/UsageLimitSources.ts";
import * as FleetProfileService from "../remote/FleetProfileService.ts";
import * as FleetService from "../fleet/FleetService.ts";
import * as UsageGathering from "./UsageGathering.ts";

it.effect(
  "gathers only on demand, coalesces callers, retains unreachable readings across restarts and recovers",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-12-08T12:00:00Z");
      yield* TestClock.setTime(DateTime.toEpochMillis(now));
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-usage-gather-" });
      const localId = EnvironmentId.make("local");
      const peerId = EnvironmentId.make("peer");
      let sourceReads = 0;
      let nativeReads = 0;
      let peerReads = 0;
      let sleeping = false;
      let departed = false;
      const provider = (id: string, checkedAt: string): ServerProvider => ({
        instanceId: ProviderInstanceId.make(id),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt,
        models: [
          { slug: "secret-model", name: "Private model", isCustom: false, capabilities: null },
        ],
        slashCommands: [],
        skills: [],
        usageLimits: { checkedAt, windows: [] },
      });
      let native = [provider("codex", DateTime.formatIso(now))];
      const reading = (): FleetUsageReading => ({
        environmentId: peerId,
        label: "Peer Mac",
        readAt: DateTime.formatIso(now),
        providers: [],
        sources: [
          {
            id: UsageLimitSourceId.make("hub"),
            kind: "cliproxy",
            label: "Hub",
            checkedAt: DateTime.formatIso(now),
            accounts: [
              {
                id: "account",
                driver: ProviderDriverKind.make("codex"),
                email: "account@example.com",
                usageLimits: {
                  checkedAt: DateTime.formatIso(now),
                  windows: [
                    {
                      id: "weekly",
                      kind: "weekly",
                      label: "Weekly",
                      usedPercent: 42,
                      resetsAt: DateTime.formatIso(
                        DateTime.makeUnsafe(DateTime.toEpochMillis(now) + 12 * 60_000),
                      ),
                    },
                  ],
                },
              },
            ],
          },
        ],
      });
      const deps = Layer.mergeAll(
        Layer.succeed(ServerConfig.ServerConfig, { ...config, stateDir }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId: localId,
            label: "Local Mac",
            platform: { os: "darwin", arch: "arm64" },
            serverVersion: "0.0.1",
            capabilities: { repositoryIdentity: true },
          }),
        }),
        Layer.mock(UsageLimitSources.UsageLimitSources)({
          // Live snapshots carry optional fields set to undefined, unlike decoded ones.
          current: Effect.sync(() => [{ ...reading().sources[0]!, error: undefined }]),
          refreshIfOlderThan: () =>
            Effect.sync(() => {
              sourceReads++;
            }),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.sync(() => native),
          refreshUsageLimits: (id) =>
            Effect.gen(function* () {
              nativeReads++;
              expect(id).toBe(ProviderInstanceId.make("codex"));
              const checkedAt = DateTime.formatIso(yield* DateTime.now);
              native = [provider("codex", checkedAt)];
            }),
        }),
        Layer.mock(FleetProfileService.FleetProfileService)({
          fleetChanges: Stream.empty,
          searchHostView: Effect.sync(() => ({
            departed,
            localEnvironmentId: localId,
            searchHost: null,
            fleetKnown: true,
            searchHostKnown: true,
            environments: [
              {
                version: 1,
                platform: "darwin",
                environmentId: peerId,
                label: "Peer Mac",
                endpoints: [],
                updatedAt: DateTime.formatIso(now),
              },
            ],
          })),
        }),
        Layer.mock(FleetService.FleetService)({
          readPeerUsage: () =>
            Effect.suspend(() => {
              peerReads++;
              return sleeping
                ? Effect.fail(new FleetError({ message: "asleep" }))
                : Effect.map(DateTime.now, (time) => ({
                    ...reading(),
                    readAt: DateTime.formatIso(time),
                  }));
            }),
        }),
      );
      const open = UsageGathering.UsageGathering.pipe(
        Effect.provide(UsageGathering.layer.pipe(Layer.provide(deps))),
      );
      const first = yield* open;
      yield* TestClock.adjust("10 minutes");
      expect([sourceReads, nativeReads, peerReads]).toEqual([0, 0, 0]);
      yield* Effect.all([first.gather, first.gather, first.gather], { concurrency: "unbounded" });
      expect([sourceReads, nativeReads, peerReads]).toEqual([1, 1, 1]);
      const fresh = yield* first.current;
      // Every config snapshot carries this value, and the RPC encoder rejects non-JSON values.
      expect(fresh).toStrictEqual(JSON.parse(JSON.stringify(fresh)));
      const compact = fresh.machines.find((m) => m.environmentId === localId)!.providers;
      expect(compact).toHaveLength(1);
      expect(compact[0]?.instanceId).toBe("codex");
      expect(compact[0]).not.toHaveProperty("models");
      expect(fresh.machines.find((m) => m.environmentId === peerId)).toMatchObject({
        unreachableSince: null,
        sources: [{ accounts: [{ email: "account@example.com" }] }],
      });
      yield* TestClock.adjust("61 seconds");
      yield* first.gather;
      expect(yield* first.current).toEqual(fresh);
      expect([sourceReads, nativeReads, peerReads]).toEqual([1, 1, 1]);
      yield* TestClock.adjust("61 seconds");
      yield* first.gather;
      expect(peerReads).toBe(2);
      // A recent reading from the Mac's own loop still satisfies a five-minute request.
      yield* TestClock.adjust("5 minutes");
      const loopCheckedAt = DateTime.formatIso(
        DateTime.makeUnsafe(DateTime.toEpochMillis(yield* DateTime.now) - 2 * 60_000),
      );
      native = [
        provider("codex", loopCheckedAt),
        { ...provider("invalid", loopCheckedAt), displayName: "" },
      ];
      const readsBeforeLocal = nativeReads;
      const local = yield* first.local(5 * 60_000);
      expect(nativeReads).toBe(readsBeforeLocal);
      expect(local.providers).toHaveLength(1);
      expect(local.providers[0]?.usageLimits?.checkedAt).toBe(loopCheckedAt);
      native = native.filter((p) => p.instanceId === "codex");
      yield* TestClock.adjust("61 seconds");
      yield* first.local(60_000);
      expect(nativeReads).toBe(readsBeforeLocal + 1);
      sleeping = true;
      yield* TestClock.adjust("5 minutes");
      yield* first.gather;
      const lost = (yield* first.current).machines.find((m) => m.environmentId === peerId)!;
      expect(lost.lastReachedAt).not.toBeNull();
      expect(lost.unreachableSince).not.toBeNull();
      expect(lost.sources).toEqual(reading().sources);
      const restarted = yield* open;
      expect((yield* restarted.current).machines.find((m) => m.environmentId === peerId)).toEqual(
        lost,
      );
      yield* restarted.gather;
      expect(
        (yield* restarted.current).machines.find((m) => m.environmentId === peerId)
          ?.unreachableSince,
      ).toBe(lost.unreachableSince);
      const readsAfterFailure = peerReads;
      yield* restarted.gather;
      expect(peerReads).toBe(readsAfterFailure);
      sleeping = false;
      yield* TestClock.adjust("61 seconds");
      yield* restarted.gather;
      expect(
        (yield* restarted.current).machines.find((m) => m.environmentId === peerId)
          ?.unreachableSince,
      ).toBeNull();
      departed = true;
      expect((yield* restarted.current).machines.map((machine) => machine.environmentId)).toEqual([
        localId,
      ]);
      yield* TestClock.adjust("61 seconds");
      yield* restarted.gather;
      expect(
        (yield* (yield* open).current).machines.map((machine) => machine.environmentId),
      ).toEqual([localId]);
    }).pipe(
      Effect.provide(
        ServerConfig.layerTest("/test", { prefix: "mtalk-usage-config-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
);
