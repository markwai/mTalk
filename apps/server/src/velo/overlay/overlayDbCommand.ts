// oxlint-disable effecttsgo/global-json-in-effect -- Internal unlisted CLI stdout JSON framing matching servicePreflight.ts.
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Command, Flag } from "effect/cli";

import {
  backupOverlayDatabasesOnce,
  discardOverlayDatabases,
  overlayDatabaseBackupBlocker,
  overlayDatabaseRestorePending,
  pruneOrphanedOverlayBackups,
  restoreOverlayDatabases,
} from "./DatabaseTrial.ts";

export const overlayDbCommand = Command.make("__overlay-db", {
  action: Flag.String("action"),
  baseDir: Flag.String("base-dir"),
  shellBuildId: Flag.String("shell-build-id"),
  trialId: Flag.String("trial-id").pipe(Flag.optional),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ action, baseDir, shellBuildId, trialId }) =>
    Effect.gen(function* () {
      const id = Option.getOrUndefined(trialId);
      switch (action) {
        case "blocker": {
          const blocker = yield* Effect.promise(() =>
            overlayDatabaseBackupBlocker(baseDir, shellBuildId),
          );
          yield* Console.log(JSON.stringify({ blocker: blocker ?? null }));
          return;
        }
        case "backup": {
          if (!id) return yield* Effect.die(new Error("--trial-id is required for backup"));
          yield* Effect.promise(() => backupOverlayDatabasesOnce(baseDir, shellBuildId, id));
          yield* Console.log(JSON.stringify({ ok: true }));
          return;
        }
        case "restore": {
          if (!id) return yield* Effect.die(new Error("--trial-id is required for restore"));
          yield* Effect.promise(() => restoreOverlayDatabases(baseDir, shellBuildId, id));
          yield* Console.log(JSON.stringify({ ok: true }));
          return;
        }
        case "discard": {
          if (!id) return yield* Effect.die(new Error("--trial-id is required for discard"));
          yield* Effect.promise(() => discardOverlayDatabases(baseDir, shellBuildId, id));
          yield* Console.log(JSON.stringify({ ok: true }));
          return;
        }
        case "pending": {
          if (!id) return yield* Effect.die(new Error("--trial-id is required for pending"));
          const pending = yield* Effect.promise(() =>
            overlayDatabaseRestorePending(baseDir, shellBuildId, id),
          );
          yield* Console.log(JSON.stringify({ pending }));
          return;
        }
        case "prune": {
          yield* Effect.promise(() => pruneOrphanedOverlayBackups(baseDir, shellBuildId, id));
          yield* Console.log(JSON.stringify({ ok: true }));
          return;
        }
        default:
          return yield* Effect.die(new Error(`Unknown __overlay-db action: ${action}`));
      }
    }),
  ),
);
