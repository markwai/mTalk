import type { MtalkBuildInfo } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, Prompt } from "effect/cli";
import * as CliError from "effect/cli/CliError";

import * as MtalkUpdateService from "./MtalkUpdateService.ts";

const installationRefusal =
  "mtalk update replaces /Applications/mTalk.app from markwai/mTalk releases; it only runs on a Mac with mTalk in /Applications.";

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
  const fleetTag = /^fleet-\d{8}-\d{6}$/;
  const older =
    input.current.releaseTag &&
    fleetTag.test(input.current.releaseTag) &&
    fleetTag.test(input.targetTag)
      ? input.targetTag < input.current.releaseTag
      : Boolean(
          input.currentPublishedAt &&
          input.targetPublishedAt &&
          Date.parse(input.targetPublishedAt) < Date.parse(input.currentPublishedAt),
        );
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
        "mtalk update needs confirmation. Without a TTY, pass --yes to replace the app and restart the installed background service.",
    } as const;
  }
  return { kind: input.assumeYes ? "apply" : "confirm" } as const;
}

export const updateCommand = Command.make("update", {
  tag: Argument.String("tag").pipe(Argument.optional),
  yes: Flag.Boolean("yes").pipe(Flag.withAlias("y"), Flag.withDefault(false)),
  allowDowngrade: Flag.Boolean("allow-downgrade").pipe(Flag.withDefault(false)),
}).pipe(
  Command.withDescription("Update /Applications/mTalk.app from markwai/mTalk releases."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const current = MtalkUpdateService.readBundledBuildInfo();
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
        `${current.releaseTag ?? "local build"} (${current.commit ?? "unknown commit"}) → ${target.latestTag}`,
      );
      let currentPublishedAt: string | null = null;
      if (
        current.releaseTag &&
        current.releaseTag !== target.latestTag &&
        (!/^fleet-\d{8}-\d{6}$/.test(current.releaseTag) ||
          !/^fleet-\d{8}-\d{6}$/.test(target.latestTag))
      ) {
        // Local builds have no release publication date; use their build stamp.
        currentPublishedAt = current.releaseTag.startsWith("local-")
          ? current.builtAt
          : (yield* service.check(current.releaseTag)).latestPublishedAt;
      }
      const decision = decideMtalkUpdate({
        ...options,
        targetTag: target.latestTag,
        targetPublishedAt: target.latestPublishedAt,
        currentPublishedAt,
      });
      if (decision.kind === "current") {
        yield* Console.log("mTalk is already current.");
        return;
      }
      if (decision.kind === "refuse") {
        return yield* new MtalkUpdateCommandError({ reason: decision.message });
      }
      if (!target.assetUrl || !target.checksumsUrl) {
        return yield* new MtalkUpdateCommandError({
          reason: `Release does not contain mTalk-darwin-${current.arch}.tar.gz and SHA256SUMS.`,
        });
      }
      yield* Console.log(
        "This replaces /Applications/mTalk.app. The open app and, if installed, the background service restart; agent turns and terminals running in them are interrupted. The app reopens only if it was running.",
      );
      const environment = yield* HostProcess.Environment;
      if (environment.T3_BOOT_SERVICE_UNIT) {
        yield* Console.log(
          "This terminal runs inside the background service and will disconnect when it restarts.",
        );
      }
      if (decision.kind === "confirm") {
        const confirmed = yield* Prompt.run(
          Prompt.Confirm({ message: "Install this mTalk build and restart?", initial: false }),
        ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
        if (!confirmed) {
          yield* Console.log("Left as is.");
          return;
        }
      }
      const result = yield* service.apply({ tag: target.latestTag }, { reopen: "if-running" });
      yield* Console.log(result.message);
    }).pipe(Effect.provide(MtalkUpdateService.layer)),
  ),
);
