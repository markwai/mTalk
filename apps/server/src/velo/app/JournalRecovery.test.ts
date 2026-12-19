import { expect, it } from "@effect/vitest";
import { type VeloConfigChange } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../../config.ts";
import { appTestLayer } from "./App.testkit.ts";
import { AppJournal } from "./AppJournal.ts";
import * as Config from "./VeloConfigService.ts";
import { ConfigBackend } from "./ConfigBackend.ts";

it.layer(appTestLayer)("journal crash recovery", (it) => {
  it.effect("recovers an applied intent and atomically marks its original change undone", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const backend = yield* ConfigBackend;
      const journal = yield* Effect.acquireRelease(
        Effect.sync(() => new AppJournal(`${stateDir}/velo-app.sqlite`)),
        (db) => Effect.sync(() => db.close()),
      );
      const change: VeloConfigChange = {
        changeId: "recovered-change",
        actor: "test",
        tier: "tier1",
        appliedAt: DateTime.formatIso(yield* DateTime.now),
        revertedAt: null,
        diff: {
          scope: "serverSettings",
          path: "keepAwakeWhileAgentsWork",
          before: false,
          after: true,
          beforeExists: true,
          afterExists: true,
        },
      };
      yield* Effect.sync(() => journal.intent(change));
      yield* backend.write("serverSettings", change.diff.path, true);
      const recovered = yield* Config.VeloConfigService.pipe(
        Effect.flatMap((service) => service.changes()),
        Effect.provide(Layer.fresh(Config.layer)),
      );
      expect(recovered.changes).toContainEqual(change);
      const undo: VeloConfigChange = {
        ...change,
        changeId: "recovered-undo",
        revertsChangeId: change.changeId,
        diff: { ...change.diff, before: true, after: false },
      };
      yield* Effect.sync(() => journal.intent(undo));
      yield* backend.write("serverSettings", change.diff.path, false);
      const recoveredUndo = yield* Config.VeloConfigService.pipe(
        Effect.flatMap((service) => service.changes()),
        Effect.provide(Layer.fresh(Config.layer)),
      );
      expect(
        recoveredUndo.changes.find((entry) => entry.changeId === change.changeId)?.revertedAt,
      ).toBe(undo.appliedAt);
      expect(journal.intents()).toEqual([]);
    }),
  );

  it.effect(
    "refuses credential undo on a crash-recovered secret intent so a later rotation cannot be erased",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const backend = yield* ConfigBackend;
        const journal = yield* Effect.acquireRelease(
          Effect.sync(() => new AppJournal(`${stateDir}/velo-app.sqlite`)),
          (db) => Effect.sync(() => db.close()),
        );
        const beforeSecret = yield* backend.secretState(
          "serverSettings",
          "usageLimitSources.crash-hub",
        );
        const secretIntent: VeloConfigChange = {
          changeId: "recovered-secret-add",
          actor: "test",
          tier: "tier1",
          appliedAt: DateTime.formatIso(yield* DateTime.now),
          revertedAt: null,
          diff: {
            scope: "serverSettings",
            path: "usageLimitSources.crash-hub",
            before: null,
            after: {
              kind: "cliproxy",
              label: "Crash Hub",
              url: "http://127.0.0.1:18444",
              managementKey: { stored: true },
              enabled: true,
            },
            beforeExists: false,
            afterExists: true,
          },
        };
        yield* Effect.sync(() =>
          journal.intent(secretIntent, {
            beforeHash: beforeSecret.hash,
            afterHash: "",
            hadSecretBefore: false,
            secretChanged: false,
          }),
        );
        // Simulate write succeeding before crash, followed by a later key rotation before restart.
        yield* backend.write("serverSettings", "usageLimitSources.crash-hub", {
          kind: "cliproxy",
          label: "Crash Hub",
          url: "http://127.0.0.1:18444",
          managementKey: "rotated-after-crash-key",
          enabled: true,
        });
        const revertErr = yield* Config.VeloConfigService.pipe(
          Effect.flatMap((service) =>
            service
              .revert(secretIntent.changeId, {
                actor: "test",
                live: true,
                runtimeMode: "full-access",
                interactionMode: "default",
              })
              .pipe(Effect.flip),
          ),
          Effect.provide(Layer.fresh(Config.layer)),
        );
        expect(revertErr.code).toBe("conflict");
      }),
  );

  it.effect(
    "normalizes legacy mtalk* journal paths during startup intent recovery and pending confirmation",
    () =>
      Effect.gen(function* () {
        const { stateDir } = yield* ServerConfig.ServerConfig;
        const backend = yield* ConfigBackend;
        const journal = yield* Effect.acquireRelease(
          Effect.sync(() => new AppJournal(`${stateDir}/velo-app.sqlite`)),
          (db) => Effect.sync(() => db.close()),
        );
        const now = DateTime.formatIso(yield* DateTime.now);
        const legacyIntent: VeloConfigChange = {
          changeId: "legacy-intent",
          actor: "test",
          tier: "tier1",
          appliedAt: now,
          revertedAt: null,
          diff: {
            scope: "serverSettings",
            path: "mtalkHubRoutingPaused",
            before: false,
            after: true,
            beforeExists: true,
            afterExists: true,
          },
        };
        const legacyFinished: VeloConfigChange = {
          changeId: "legacy-finished",
          actor: "test",
          tier: "tier1",
          appliedAt: now,
          revertedAt: null,
          diff: {
            scope: "serverSettings",
            path: "mtalkUsageOwnAgySignIn",
            before: false,
            after: true,
            beforeExists: true,
            afterExists: true,
          },
        };
        yield* Effect.sync(() => {
          journal.intent(legacyFinished);
          journal.finish(legacyFinished);
          journal.intent(legacyIntent);
          journal.stage({
            pendingId: "legacy-pending",
            confirmationToken: "tok-legacy",
            actor: "test",
            expiresAt: "2099-01-01T00:00:00.000Z",
            diff: {
              scope: "serverSettings",
              path: "mtalkReviewGateRepository",
              before: null,
              after: "acme/confirmed-repo",
              beforeExists: true,
              afterExists: true,
            },
          });
        });
        yield* backend.write("serverSettings", "veloHubRoutingPaused", true);
        const result = yield* Config.VeloConfigService.pipe(
          Effect.flatMap((service) =>
            Effect.gen(function* () {
              const recovered = yield* service.changes();
              const confirmed = yield* service.confirm(
                { pendingId: "legacy-pending", confirmationToken: "tok-legacy" },
                {
                  actor: "test",
                  live: true,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                },
              );
              const readRepo = yield* service.read({
                scope: "serverSettings",
                path: "veloReviewGateRepository",
              });
              return { recovered, confirmed, readRepo };
            }),
          ),
          Effect.provide(Layer.fresh(Config.layer)),
        );
        expect(result.recovered.changes).toContainEqual({
          ...legacyIntent,
          diff: { ...legacyIntent.diff, path: "veloHubRoutingPaused" },
        });
        expect(result.recovered.changes).toContainEqual({
          ...legacyFinished,
          diff: { ...legacyFinished.diff, path: "veloUsageOwnAgySignIn" },
        });
        expect(result.recovered.pending).toContainEqual(
          expect.objectContaining({
            pendingId: "legacy-pending",
            diff: expect.objectContaining({ path: "veloReviewGateRepository" }),
          }),
        );
        expect(result.confirmed.status).toBe("applied");
        expect(result.readRepo.value).toBe("acme/confirmed-repo");
      }),
  );
});
