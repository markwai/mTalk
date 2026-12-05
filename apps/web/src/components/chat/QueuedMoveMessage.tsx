import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type OrchestrationV2ThreadHandoff,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { useAtomValue } from "@effect/atom-react";
import { part, plural, T, useGT } from "gt-react";
import { MonitorUpIcon, PencilIcon, PlayIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { orchestrationEnvironment } from "~/state/orchestration";
import { useEnvironmentScope } from "~/state/session";
import { canMoveThreadsAtom, threadHandoffEnvironment } from "~/state/threadHandoff";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { restoreMoveMessageToDraft, warnReturnedMessage } from "./restoreMoveMessage";

type MessageMove = Extract<OrchestrationV2ThreadHandoff, { state: "pending" }> & {
  readonly message: NonNullable<
    Extract<OrchestrationV2ThreadHandoff, { state: "pending" }>["message"]
  >;
};

export const isMessageMove = (
  handoff: OrchestrationV2ThreadHandoff | null | undefined,
): handoff is MessageMove => handoff?.state === "pending" && handoff.message !== undefined;

/**
 * Cancels the move `handoffId` waiting on a thread; resolves to null once the thread no longer
 * holds it, or to the failure. When the cancel's answer is lost, the thread as the server has it
 * now decides, since the cancel may have gone through: a move no longer there let its message go.
 */
export function useCancelQueuedMove() {
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const readThreadFamily = useAtomQueryRunner(orchestrationEnvironment.threadFamily, {
    reportFailure: false,
    refresh: true,
  });
  return async (threadRef: ScopedThreadRef, handoffId: string) => {
    const { environmentId, threadId } = threadRef;
    // Only this move: one another device queued since is not this device's to remove.
    const result = await cancel({ environmentId, input: { threadId, handoffId } });
    if (result._tag !== "Failure") return null;
    const family = await readThreadFamily({ environmentId, input: { threadId } });
    const now =
      family._tag === "Success"
        ? family.value.threads.find((thread) => thread.id === threadId)
        : undefined;
    return now !== undefined && now.handoff?.handoffId !== handoffId ? null : result;
  };
}

/**
 * The message that moves the thread, waiting last in its queue: nothing can go after it. It can
 * be edited or removed, which keeps the thread here; Stop holds it like any queued message.
 */
export function QueuedMoveMessage(props: {
  readonly threadRef: ScopedThreadRef;
  readonly handoff: MessageMove;
}) {
  const gt = useGT();
  const cancel = useAtomCommand(threadHandoffEnvironment.cancel, { reportFailure: false });
  const cancelQueued = useCancelQueuedMove();
  const resume = useAtomCommand(threadEnvironment.resumeThreadQueue, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const { threadRef, handoff } = props;
  const mayMove = useAtomValue(canMoveThreadsAtom(threadRef.environmentId));
  const mayResume = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const machine = handoff.label;
  const text = isAttachmentOnlyBootstrapPrompt(handoff.message.text)
    ? ""
    : replaceComposerContextReferences(handoff.message.text, (reference) => reference.label).trim();

  const run = async (
    action: () => Promise<AtomCommandResult<unknown, unknown> | null>,
    failureTitle: string,
  ): Promise<boolean> => {
    setBusy(true);
    const result = await action();
    setBusy(false);
    if (result === null || result._tag !== "Failure") return true;
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: failureTitle,
          ...(error instanceof Error ? { description: error.message } : {}),
        }),
      );
    }
    return false;
  };
  // Only this move: one another device queued since is not this device's to remove.
  const remove = () =>
    run(
      () =>
        cancel({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, handoffId: handoff.handoffId },
        }),
      gt`Could not remove the queued message`,
    );
  // Editing takes it out of the queue into the composer, beside anything typed meanwhile, and
  // picks its machine and model here, as editing a queued run does, so the next send still goes
  // there.
  const edit = async () => {
    const { message } = handoff;
    if (
      !(await run(
        () => cancelQueued(threadRef, handoff.handoffId),
        gt`Could not remove the queued message`,
      ))
    ) {
      return;
    }
    const store = useComposerDraftStore.getState();
    store.setMachinePick(threadRef, {
      environmentId: handoff.environmentId,
      label: handoff.label,
      ...(handoff.projectId === undefined ? {} : { projectId: handoff.projectId }),
    });
    if (message.modelSelection !== undefined) {
      store.setModelSelection(threadRef, message.modelSelection, {
        explicit: true,
        replaceOptions: true,
      });
    }
    warnReturnedMessage(restoreMoveMessageToDraft(threadRef, message));
  };

  return (
    <section
      aria-label={gt`Queued message that moves this thread to ${{ machine }}`}
      className="relative mx-auto flex w-full max-w-(--chat-content-max-width) flex-col items-end gap-1 pb-4"
    >
      <p className="me-1 flex items-center gap-1 text-2xs text-muted-foreground/70">
        <MonitorUpIcon aria-hidden="true" className="size-3" />
        {gt`Runs on ${{ machine }}`}
      </p>
      {/* Dashed and unfilled: a turn that has not been sent yet. */}
      <div className="flex min-w-0 max-w-[80%] flex-col rounded-2xl border border-muted-foreground/40 border-dashed px-3 py-2 text-muted-foreground text-sm">
        {text ? <p className="whitespace-pre-wrap wrap-anywhere">{text}</p> : null}
        {handoff.message.attachments.length > 0 ? (
          <p className="text-xs">
            {gt`${plural(
              { count: handoff.message.attachments.length },
              {
                one: "1 file attached",
                other: part`${{ count: handoff.message.attachments.length }} files attached`,
              },
            )}`}
          </p>
        ) : null}
      </div>
      <div className="flex items-center gap-0.5 pe-1 text-muted-foreground text-xs">
        {handoff.held === true && mayResume ? (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() =>
              void run(
                () =>
                  resume({
                    environmentId: threadRef.environmentId,
                    input: { threadId: threadRef.threadId },
                  }),
                gt`Could not send the queued message`,
              )
            }
          >
            <PlayIcon aria-hidden="true" />
            <T>Resume</T>
          </Button>
        ) : null}
        {mayMove ? (
          <>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Edit queued message`}
                  disabled={busy}
                  onClick={() => void edit()}
                />
              }
              label={gt`Edit in the composer`}
            >
              <PencilIcon aria-hidden="true" />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Remove queued message`}
                  disabled={busy}
                  onClick={() => void remove()}
                />
              }
              label={gt`Remove from queue and keep the thread here`}
            >
              <XIcon aria-hidden="true" />
            </SharedTooltipTrigger>
          </>
        ) : null}
      </div>
    </section>
  );
}
