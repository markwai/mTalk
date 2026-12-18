import { configuredProductHome, defaultProductHome } from "@t3tools/shared/productHome";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Checking active overlay trial file before local staging.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Path joins for local overlay staging CLI.
import * as NodePath from "node:path";

import type { MtalkBuildInfo } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  isOverlaySupervisorAliveSync,
  overlayStatusPath,
  overlayTrialPath,
  readJsonFile,
  type MtalkOverlayStatus,
} from "@t3tools/shared/mtalk/overlay";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import { probeActiveAgentTurnsFromFile } from "../overlay/activeWork.ts";
import { stageOverlayFromDirectory } from "../overlay/extract.ts";
import * as MtalkUpdateService from "./MtalkUpdateService.ts";

const installationRefusal =
  "velo update replaces /Applications/Velo.app from markwai/mTalk releases; it only runs on a Mac with Velo in /Applications.";

class MtalkUpdateCommandError extends Schema.TaggedError<MtalkUpdateCommandError>()(
  "MtalkUpdateCommandError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
  override get [CliError.userMessage]() {
    return this.message;
  }
}

/** A published release's date is needed only when tags can't be compared directly. */
function needsCurrentReleaseDate(currentTag: string | null, targetTag: string): boolean {
  if (!currentTag || currentTag === targetTag || currentTag.startsWith("local-")) return false;
  return (
    !MtalkUpdateService.FLEET_RELEASE_TAG.test(currentTag) ||
    !MtalkUpdateService.FLEET_RELEASE_TAG.test(targetTag)
  );
}

export function decideMtalkUpdate(input: {
  readonly current: MtalkBuildInfo;
  readonly targetTag?: string;
  readonly targetPublishedAt?: string | null;
  readonly currentPublishedAt?: string | null;
  readonly allowDowngrade: boolean;
  readonly assumeYes: boolean;
  readonly interactive: boolean;
}) {
  if (input.current.platform !== "darwin" || !input.current.canSelfUpdate) {
    return { kind: "refuse", message: installationRefusal } as const;
  }
  if (input.targetTag === undefined) return { kind: "check" } as const;
  if (input.targetTag === input.current.releaseTag) return { kind: "current" } as const;
  const older = MtalkUpdateService.isReleaseOlderThanBuild({
    current: input.current,
    targetTag: input.targetTag,
    targetPublishedAt: input.targetPublishedAt,
    currentPublishedAt: input.currentPublishedAt,
  });
  if (older && !input.allowDowngrade) {
    return {
      kind: "refuse",
      message: `${input.targetTag} is older than the installed build. Pass --allow-downgrade to install it anyway.`,
    } as const;
  }
  if (!input.interactive && !input.assumeYes) {
    return {
      kind: "refuse",
      message:
        "velo update needs confirmation. Without a TTY, pass --yes to replace the app and restart the installed background service.",
    } as const;
  }
  return { kind: input.assumeYes ? "apply" : "confirm" } as const;
}

export const updateCommand = Command.make("update", {
  tag: Argument.String("tag").pipe(Argument.optional),
  yes: Flag.Boolean("yes").pipe(Flag.withAlias("y"), Flag.withDefault(false)),
  force: Flag.Boolean("force").pipe(Flag.withAlias("f"), Flag.withDefault(false)),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(Flag.withDefault(false)),
  fromDir: Flag.String("from-dir").pipe(Flag.optional),
  releaseTag: Flag.String("release-tag").pipe(Flag.optional),
  commit: Flag.String("commit").pipe(Flag.optional),
  buildId: Flag.String("build-id").pipe(Flag.optional),
}).pipe(
  Command.withDescription("Update /Applications/Velo.app from markwai/mTalk releases."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const environment = yield* HostProcess.Environment;
      const baseDir =
        configuredProductHome(environment) ||
        environment.T3CODE_HOME?.trim() ||
        defaultProductHome();
      const current = MtalkUpdateService.readBundledBuildInfo(baseDir);

      const fromDirValue = Option.getOrUndefined(flags.fromDir);
      if (fromDirValue) {
        if (
          !current.overlaySupported ||
          !current.shellBuildId ||
          !current.shellCompatHash ||
          !current.nativeRuntimeHash
        ) {
          return yield* new MtalkUpdateCommandError({
            reason:
              "Installed /Applications/Velo.app does not support app-code overlays (run a full build with --full first).",
          });
        }
        if (!flags.force) {
          const probe = probeActiveAgentTurnsFromFile(
            NodePath.join(baseDir, "userdata", "statev2.sqlite"),
          );
          if (!probe.ok) {
            return yield* new MtalkUpdateCommandError({
              reason: `Could not inspect active agent work (${probe.reason}). Rerun with --force to override.`,
            });
          }
          if (probe.count > 0) {
            return yield* new MtalkUpdateCommandError({
              reason: `${probe.count} active agent task(s) running. Wait for them to finish or rerun with --force.`,
            });
          }
        }
        if (
          NodeFS.existsSync(overlayTrialPath(baseDir, current.shellBuildId)) &&
          isOverlaySupervisorAliveSync(baseDir, current.shellBuildId)
        ) {
          return yield* new MtalkUpdateCommandError({
            reason: "An app-code overlay trial is already in progress on this Mac.",
          });
        }
        const nowMs = yield* Clock.currentTimeMillis;
        const builtAt = DateTime.formatIso(yield* DateTime.now);
        const localCommit = Option.getOrUndefined(flags.commit) ?? current.commit ?? "local";
        const localTag =
          Option.getOrUndefined(flags.releaseTag) ?? `local-${localCommit.slice(0, 7)}`;
        const localBuildId = Option.getOrUndefined(flags.buildId) ?? `local-${nowMs.toString(36)}`;
        const staged = yield* Effect.tryPromise({
          try: () =>
            stageOverlayFromDirectory({
              baseDir,
              shellBuildId: current.shellBuildId!,
              sourceDir: NodePath.resolve(fromDirValue),
              bundledClientDir: MtalkUpdateService.resolveBundledClientDir(),
              ...(flags.force ? { force: true } : {}),
              meta: {
                releaseTag: localTag,
                commit: localCommit,
                builtAt,
                appCodeBuildId: localBuildId,
                shellBuildId: current.shellBuildId!,
                shellCompatHash: current.shellCompatHash!,
                nativeRuntimeHash: current.nativeRuntimeHash!,
                source: "local",
              },
            }),
          catch: (cause) =>
            new MtalkUpdateCommandError({
              reason: cause instanceof Error ? cause.message : String(cause),
            }),
        });
        if (!isOverlaySupervisorAliveSync(baseDir, current.shellBuildId)) {
          yield* Console.log(
            `Staged local app-code overlay ${localTag} (${staged.generationId}); Velo.app is not running, so it will activate on next launch.`,
          );
          return;
        }
        yield* Console.log(
          `Staged local app-code overlay ${localTag} (${staged.generationId}). Waiting for Velo.app to activate…`,
        );
        const statusFile = overlayStatusPath(baseDir, current.shellBuildId);
        const deadline = (yield* Clock.currentTimeMillis) + 120_000;
        let supervisorMissingSince: number | null = null;
        while ((yield* Clock.currentTimeMillis) < deadline) {
          const status = yield* Effect.promise(() => readJsonFile<MtalkOverlayStatus>(statusFile));
          if (status && status.requestId === staged.request.requestId) {
            if (status.state === "succeeded") {
              yield* Console.log(status.message);
              return;
            }
            if (status.state === "failed" || status.state === "rolled-back") {
              return yield* new MtalkUpdateCommandError({ reason: status.message });
            }
          }
          if (!isOverlaySupervisorAliveSync(baseDir, current.shellBuildId)) {
            const nowPoll = yield* Clock.currentTimeMillis;
            supervisorMissingSince ??= nowPoll;
            if (nowPoll - supervisorMissingSince >= 5_000) {
              break;
            }
          } else {
            supervisorMissingSince = null;
          }
          yield* Effect.sleep(200);
        }
        yield* Console.log(
          isOverlaySupervisorAliveSync(baseDir, current.shellBuildId)
            ? "Overlay trial is still running in Velo.app; check Settings → Updates for completion."
            : "Overlay staged and queued; Velo.app is closed, so it will activate on next launch.",
        );
        return;
      }

      const options = {
        current,
        allowDowngrade: flags.allowDowngrade,
        assumeYes: flags.yes,
        interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
      };
      const eligibility = decideMtalkUpdate(options);
      if (eligibility.kind === "refuse") {
        return yield* new MtalkUpdateCommandError({ reason: eligibility.message });
      }
      const service = yield* MtalkUpdateService.MtalkUpdateService;
      const target = yield* service.check(Option.getOrUndefined(flags.tag));
      if (!target.latestTag) {
        return yield* new MtalkUpdateCommandError({ reason: "The release has no tag." });
      }
      yield* Console.log(
        `${current.releaseTag ?? "local build"} (${current.commit ?? "unknown commit"}) → ${target.latestTag}${target.plannedTier === "app-code" ? " (fast app-code overlay)" : ""}`,
      );
      // A deleted release has no date; the downgrade check then can't tell, so it lets it through.
      const currentPublishedAt = needsCurrentReleaseDate(current.releaseTag, target.latestTag)
        ? yield* service.check(current.releaseTag!).pipe(
            Effect.map((release) => release.latestPublishedAt),
            Effect.orElseSucceed(() => null),
          )
        : null;
      const decision = decideMtalkUpdate({
        ...options,
        targetTag: target.latestTag,
        targetPublishedAt: target.latestPublishedAt,
        currentPublishedAt,
      });
      if (decision.kind === "current") {
        yield* Console.log("Velo is already current.");
        return;
      }
      if (decision.kind === "refuse") {
        return yield* new MtalkUpdateCommandError({ reason: decision.message });
      }
      if (!target.assetUrl || !target.checksumsUrl) {
        return yield* new MtalkUpdateCommandError({
          reason: `Release does not contain ${MtalkUpdateService.macArchiveName(current.arch)} and SHA256SUMS.`,
        });
      }
      yield* Console.log(
        target.plannedTier === "app-code"
          ? "This updates Velo's server and UI in place without replacing /Applications/Velo.app. Running agent turns, background commands, and open terminals will be interrupted."
          : "This replaces /Applications/Velo.app. The open app and, if installed, the background service restart; agent turns, background commands, and terminals running in them are interrupted. The app reopens only if it was running.",
      );
      if (environment.T3_BOOT_SERVICE_UNIT) {
        yield* Console.log(
          "This terminal runs inside the background service and will disconnect when it restarts.",
        );
      }
      if (decision.kind === "confirm") {
        const confirmed = yield* Prompt.run(
          Prompt.Confirm({ message: "Install this Velo build and restart?", initial: false }),
        ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
        if (!confirmed) {
          yield* Console.log("Left as is.");
          return;
        }
      }
      const result = yield* service.apply(
        { tag: target.latestTag, force: flags.force },
        { reopen: "if-running", wait: true },
      );
      if (!result.started && result.blockedByActiveWork) {
        return yield* new MtalkUpdateCommandError({ reason: result.message });
      }
      yield* Console.log(result.message);
    }).pipe(
      Effect.catchTags({
        MtalkRemoteError: (error) =>
          Effect.fail(new MtalkUpdateCommandError({ reason: error.message })),
      }),
      Effect.provide(MtalkUpdateService.layer),
    ),
  ),
);
