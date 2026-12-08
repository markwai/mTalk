import { expect, it } from "@effect/vitest";
import { type MtalkConfigChange } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ServerConfig from "../../config.ts";
import { appTestLayer } from "./App.testkit.ts";
import { AppJournal } from "./AppJournal.ts";
import * as Config from "./MtalkConfigService.ts";
import { ConfigBackend } from "./ConfigBackend.ts";

it.layer(appTestLayer)("journal crash recovery", (it) => {
  it.effect("recovers an applied intent and atomically marks its original change undone", () =>
    Effect.gen(function* () {
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const backend = yield* ConfigBackend;
      const journal = yield* Effect.acquireRelease(
        Effect.sync(() => new AppJournal(`${stateDir}/mtalk-app.sqlite`)),
        (db) => Effect.sync(() => db.close()),
      );
      const change: MtalkConfigChange = {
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
      const recovered = yield* Config.MtalkConfigService.pipe(
        Effect.flatMap((service) => service.changes()),
        Effect.provide(Layer.fresh(Config.layer)),
      );
      expect(recovered.changes).toContainEqual(change);
      const undo: MtalkConfigChange = {
        ...change,
        changeId: "recovered-undo",
        revertsChangeId: change.changeId,
        diff: { ...change.diff, before: true, after: false },
      };
      yield* Effect.sync(() => journal.intent(undo));
      yield* backend.write("serverSettings", change.diff.path, false);
      const recoveredUndo = yield* Config.MtalkConfigService.pipe(
        Effect.flatMap((service) => service.changes()),
        Effect.provide(Layer.fresh(Config.layer)),
      );
      expect(
        recoveredUndo.changes.find((entry) => entry.changeId === change.changeId)?.revertedAt,
      ).toBe(undo.appliedAt);
      expect(journal.intents()).toEqual([]);
    }),
  );
});
