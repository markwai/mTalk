import {
  CommandId,
  WS_METHODS as W,
  WorkstreamError,
  type WorkstreamSnapshotInput,
  type WorkstreamSend,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Organizer from "./WorkstreamOrganizer.ts";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { newCommandId } from "../../mcp/threadAccess.ts";
import * as WorkstreamChat from "./WorkstreamChat.ts";

const isWorkstreamError = Schema.is(WorkstreamError);
const toRenameError = (cause: unknown) =>
  isWorkstreamError(cause) ? cause : new WorkstreamError({ stage: "rename", cause });

export const handlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(Organizer.WorkstreamOrganizer);
  const call = <A>(
    run: (s: Organizer.WorkstreamOrganizer["Service"]) => Effect.Effect<A, WorkstreamError>,
  ) =>
    Option.isSome(service)
      ? run(service.value)
      : Effect.fail(new WorkstreamError({ stage: "unsupported" }));
  const chat = Option.isSome(service)
    ? yield* WorkstreamChat.WorkstreamChat.pipe(
        Effect.provide(WorkstreamChat.layer),
        Effect.provideService(Organizer.WorkstreamOrganizer, service.value),
        Effect.asSome,
      )
    : Option.none();
  const renameLocked = Effect.fn("Workstreams.renameLocked")(function* (
    input: { from: string; to: string; merge: boolean },
    operation: CommandId,
  ) {
    if (input.from === input.to) return;
    const lead = yield* call((s) => s.lead(input.from));
    if (lead) {
      const available = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
      if (Option.isNone(available))
        return yield* new WorkstreamError({ stage: "lead-unavailable" });
      const threads = available.value;
      if (input.merge)
        yield* threads.dispatch({
          type: "thread.archive",
          commandId: CommandId.make(`ws:merge:${operation}:${lead}:${input.to}`),
          threadId: lead,
        });
      else {
        yield* threads.dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(`ws:rename:${operation}:${lead}:${input.to}`),
          threadId: lead,
          title: input.to,
        });
        for (const [tag, tagged] of [
          [`ws-lead:${input.to}`, true],
          [`ws-lead:${input.from}`, false],
        ] as const)
          yield* threads.dispatch({
            type: "thread.tag.set",
            commandId: CommandId.make(`ws:retag:${operation}:${lead}:${tag}:${tagged}`),
            threadId: lead,
            tag,
            tagged,
          });
      }
    }
    yield* call((s) => s.rename(input.from, input.to, input.merge));
    yield* WorkstreamChat.retagStartedAfterRename(input.from, input.to, operation);
  });
  return {
    [W.mtalkWorkstreamsSnapshot]: ({ adoptGoal, ...snapshot }: WorkstreamSnapshotInput) =>
      call((s) => s.snapshot(snapshot, adoptGoal === true)),
    [W.mtalkWorkstreamsSend]: (input: WorkstreamSend) =>
      Option.isSome(chat)
        ? chat.value.send(input)
        : Effect.fail(new WorkstreamError({ stage: "unsupported" })),
    [W.mtalkWorkstreamsSends]: (input: { name: string }) => call((s) => s.sends(input.name)),
    [W.mtalkWorkstreamsEvidence]: (input: {
      threadIds?: Parameters<Organizer.WorkstreamOrganizer["Service"]["digest"]>[0];
    }) => call((s) => s.evidence(input.threadIds)),
    [W.mtalkWorkstreamsDigest]: (input: {
      threadIds: Parameters<Organizer.WorkstreamOrganizer["Service"]["digest"]>[0];
    }) => call((s) => s.digest(input.threadIds)),
    [W.mtalkWorkstreamsStatus]: () => call((s) => s.status()),
    [W.mtalkWorkstreamsRename]: Effect.fn("Workstreams.rename")(function* (input: {
      from: string;
      to: string;
      merge: boolean;
      operationId?: CommandId;
    }) {
      const operation = input.operationId ?? (yield* newCommandId());
      // Hold both names for the whole rename so an in-flight send finishes first.
      return yield* call((s) =>
        s.withNameLocks(
          [input.from, input.to],
          renameLocked(input, operation).pipe(Effect.mapError(toRenameError)),
        ),
      );
    }, Effect.mapError(toRenameError)),
    [W.mtalkWorkstreamsForget]: (input: {
      threads: Parameters<Organizer.WorkstreamOrganizer["Service"]["forget"]>[0];
    }) => call((s) => s.forget(input.threads)),
    [W.mtalkWorkstreamsPlace]: (
      input: Parameters<Organizer.WorkstreamOrganizer["Service"]["place"]>[0],
    ) => call((s) => s.place(input)),
    [W.mtalkWorkstreamsBriefRead]: (input: { name: string }) =>
      call((s) => s.briefRead(input.name)),
    [W.mtalkWorkstreamsBriefWrite]: (
      input: Parameters<Organizer.WorkstreamOrganizer["Service"]["briefWrite"]>[0],
    ) => call((s) => s.briefWrite(input)),
    [W.mtalkWorkstreamsGoals]: (
      input: Parameters<Organizer.WorkstreamOrganizer["Service"]["goals"]>[0],
    ) => call((s) => s.goals(input)),
    [W.mtalkWorkstreamsSuggestions]: (
      input: Parameters<Organizer.WorkstreamOrganizer["Service"]["suggestions"]>[0],
    ) => call((s) => s.suggestions(input)),
    [W.mtalkWorkstreamsBuild]: (
      input: Parameters<Organizer.WorkstreamOrganizer["Service"]["build"]>[0],
    ) => call((s) => s.build(input)),
  };
});
