import {
  CommandId,
  MessageId,
  WS_METHODS as W,
  WorkstreamError,
  type WorkstreamSnapshot,
  type WorkstreamLaunch,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Organizer from "./WorkstreamOrganizer.ts";

import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import { WORKSTREAM_CHAT_RULES } from "./chatRules.ts";

export const handlers = Effect.gen(function* () {
  const service = yield* Effect.serviceOption(Organizer.WorkstreamOrganizer);
  const call = <A>(
    run: (s: Organizer.WorkstreamOrganizer["Service"]) => Effect.Effect<A, WorkstreamError>,
  ) =>
    Option.isSome(service)
      ? run(service.value)
      : Effect.fail(new WorkstreamError({ stage: "unsupported" }));
  return {
    [W.mtalkWorkstreamsSnapshot]: (input: WorkstreamSnapshot) => call((s) => s.snapshot(input)),
    [W.mtalkWorkstreamsForwards]: (input: { id?: string; after?: string }) =>
      call((s) => s.forwards(input.id, input.after)),
    [W.mtalkWorkstreamsForwardAck]: (input: { id: string }) => call((s) => s.forwardAck(input.id)),
    [W.mtalkWorkstreamsLaunch]: (input: WorkstreamLaunch) =>
      Effect.gen(function* () {
        const available = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
        if (Option.isNone(available)) return yield* new WorkstreamError({ stage: "unsupported" });
        const threads = available.value;
        const threadId = yield* call((s) => s.claimLead(input.name, input.threadId));
        input = { ...input, threadId };
        const existing = yield* threads
          .getThreadShell(input.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          existing &&
          !(existing.tags ?? []).includes(`ws-lead:${input.name}`) &&
          !(yield* threads.hasReceipt(CommandId.make(`ws:create:${input.threadId}`)))
        )
          return yield* new WorkstreamError({ stage: "lead-conflict" });
        if (existing) input = { ...input, projectId: existing.projectId };
        if (!existing) {
          yield* threads.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`ws:create:${input.threadId}`),
            threadId: input.threadId,
            projectId: input.projectId,
            title: input.name,
            titleRenamed: true,
            modelSelection: input.modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
        }
        yield* threads.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`ws:lead:${input.threadId}`),
          threadId: input.threadId,
          tag: `ws-lead:${input.name}`,
          tagged: true,
        });
        yield* threads.sendToThread({
          projectId: input.projectId,
          threadId: input.threadId,
          commandId: CommandId.make(`ws:instructions:${input.threadId}`),
          messageId: MessageId.make(`ws:instructions:${input.threadId}`),
          text: `Workstream name: ${input.name}. ${WORKSTREAM_CHAT_RULES}\nCall the read tool now. The user's actual message follows separately; do not forward these setup instructions.`,
          attachments: [],
          mode: "queue",
          createdBy: "agent",
          creationSource: "web",
        });
        yield* threads.sendToThread({
          projectId: input.projectId,
          threadId: input.threadId,
          commandId: CommandId.make(`ws:first:${input.messageId}`),
          messageId: input.messageId,
          text: input.text,
          attachments: [],
          mode: "queue",
          createdBy: "user",
          creationSource: "web",
        });
        return { threadId: input.threadId };
      }).pipe(Effect.mapError((cause) => new WorkstreamError({ stage: "launch", cause }))),
    [W.mtalkWorkstreamsEvidence]: (input: {
      threadIds?: Parameters<Organizer.WorkstreamOrganizer["Service"]["digest"]>[0];
    }) => call((s) => s.evidence(input.threadIds)),
    [W.mtalkWorkstreamsDigest]: (input: {
      threadIds: Parameters<Organizer.WorkstreamOrganizer["Service"]["digest"]>[0];
    }) => call((s) => s.digest(input.threadIds)),
    [W.mtalkWorkstreamsStatus]: () => call((s) => s.status()),
    [W.mtalkWorkstreamsRename]: (input: { from: string; to: string; merge: boolean }) =>
      call((s) => s.rename(input.from, input.to, input.merge)),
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
  };
});
