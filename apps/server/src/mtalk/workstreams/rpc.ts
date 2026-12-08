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
import { assertWorkstreamLink } from "./linkAccess.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { newCommandId } from "../../mcp/threadAccess.ts";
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
    [W.mtalkWorkstreamsForwards]: Effect.fnUntraced(function* (input: {
      id?: string;
      after?: number;
    }) {
      const rows = yield* call((s) => s.forwards(input.id, input.after));
      const identity = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
      const local = Option.isSome(identity) ? yield* identity.value.getEnvironmentId : null;
      const checked = [];
      for (const row of rows) {
        if (row.status === "failed" || row.status === "delivered" || row.environmentId === local) {
          checked.push(row);
          continue;
        }
        const valid = yield* assertWorkstreamLink(row.environmentId).pipe(Effect.result);
        if (valid._tag === "Failure") {
          const reason = "The machine link was revoked, expired, or no longer permits full access";
          yield* call((s) => s.forwardAck(row.id, reason));
          checked.push({ ...row, status: "failed" as const, reason });
        } else checked.push(row);
      }
      return checked;
    }),
    [W.mtalkWorkstreamsForwardAck]: (input: { id: string; reason?: string }) =>
      call((s) => s.forwardAck(input.id, input.reason)),
    [W.mtalkWorkstreamsLaunch]: Effect.fn("Workstreams.launch")(
      function* (input: WorkstreamLaunch) {
        const available = yield* Effect.serviceOption(ThreadManagement.ThreadManagementService);
        if (Option.isNone(available)) return yield* new WorkstreamError({ stage: "unsupported" });
        const threads = available.value;
        const requested = input.threadId;
        const claimed = yield* call((s) => s.lead(input.name));
        const claimedShell = claimed
          ? yield* threads.getThreadShell(claimed).pipe(Effect.orElseSucceed(() => null))
          : null;
        const dead =
          claimed && (!claimedShell || claimedShell.archivedAt || claimedShell.deletedAt)
            ? claimed
            : null;
        if (claimed && !dead) input = { ...input, threadId: claimed };
        const existing = yield* threads
          .getThreadShell(input.threadId)
          .pipe(Effect.orElseSucceed(() => null));
        const leadTags = existing?.tags?.filter((t) => t.startsWith("ws-lead:")) ?? [];
        if (
          existing &&
          (existing.archivedAt ||
            existing.deletedAt ||
            leadTags.some((t) => t !== `ws-lead:${input.name}`) ||
            (!leadTags.length &&
              !(yield* threads.hasReceipt(CommandId.make(`ws:create:${input.threadId}`)))))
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
        const threadId = dead
          ? yield* call((s) => s.replaceLead(input.name, dead, requested))
          : yield* call((s) => s.claimLead(input.name, input.threadId));
        if (threadId !== input.threadId) {
          if (!existing)
            yield* threads.dispatch({
              type: "thread.archive",
              commandId: CommandId.make(`ws:unused:${input.threadId}`),
              threadId: input.threadId,
            });
          const winner = yield* threads.getThreadShell(threadId);
          if (
            !winner ||
            winner.archivedAt ||
            winner.deletedAt ||
            winner.tags?.some((t) => t.startsWith("ws-lead:") && t !== `ws-lead:${input.name}`)
          )
            return yield* new WorkstreamError({ stage: "lead-conflict" });
          input = { ...input, threadId, projectId: winner.projectId };
        }
        yield* threads.dispatch({
          type: "thread.tag.set",
          commandId: CommandId.make(`ws:lead:${input.threadId}:${input.name}`),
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
      },
      Effect.mapError((cause) => new WorkstreamError({ stage: "launch", cause })),
    ),
    [W.mtalkWorkstreamsEvidence]: (input: {
      threadIds?: Parameters<Organizer.WorkstreamOrganizer["Service"]["digest"]>[0];
    }) => call((s) => s.evidence(input.threadIds)),
    [W.mtalkWorkstreamsDigest]: (input: {
      threadIds: Parameters<Organizer.WorkstreamOrganizer["Service"]["digest"]>[0];
    }) => call((s) => s.digest(input.threadIds)),
    [W.mtalkWorkstreamsStatus]: () => call((s) => s.status()),
    [W.mtalkWorkstreamsRename]: Effect.fn("Workstreams.rename")(
      function* (input: { from: string; to: string; merge: boolean; operationId?: CommandId }) {
        const operation = input.operationId ?? (yield* newCommandId());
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
      },
      Effect.mapError((cause) => new WorkstreamError({ stage: "rename", cause })),
    ),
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
