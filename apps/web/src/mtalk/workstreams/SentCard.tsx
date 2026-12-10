import { workstreamReceiptAnswer } from "./chatState.logic";
import { use, useEffect, useRef } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { WorkstreamSend } from "@t3tools/shared/mtalk/workstreamChat";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { T, useGT } from "gt-react";
import { useQuietThreadShell, useQuietThreadProjection } from "../../state/entities";
import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { useWorkstreamThreadOpen } from "./chatContext";
import { Button } from "../../components/ui/button";
import ChatMarkdown from "../../components/ChatMarkdown";
import { Link } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../../threadRoutes";
export function WorkstreamSentCard({
  sent,
  receipt,
  dismiss,
  live = true,
}: {
  sent: WorkstreamSend;
  receipt?: import("@t3tools/contracts").WorkstreamSendReceipt;
  dismiss?: () => void;
  live?: boolean;
}) {
  const ctx = use(TimelineRowCtx);
  const environmentId = sent.environmentId
    ? EnvironmentId.make(sent.environmentId)
    : ctx.threadRef?.environmentId;
  const ref = environmentId ? scopeThreadRef(environmentId, ThreadId.make(sent.threadId)) : null;
  const shell = useQuietThreadShell(ref);
  const projection = useQuietThreadProjection(ref);
  const open = useWorkstreamThreadOpen();
  const gt = useGT();
  const opened = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a completed start result opens its new member in the host's beside-chat pane
  useEffect(() => {
    if (!sent.started || sent.status !== "delivered" || !open || !ref || opened.current) return;
    opened.current = true;
    open(ref);
  }, [sent.started, sent.status, open, ref]);
  const messageId = sent.forwardId ? `ws:forward:${sent.forwardId}` : sent.messageId;
  const matchedRunId = messageId
    ? projection?.projection.messages.find((m) => m.id === messageId)?.runId
    : undefined;
  const matchedRun = projection?.projection.runs.find(
    (r) => r.userMessageId === messageId || (matchedRunId != null && r.id === matchedRunId),
  );
  const run = projection && messageId ? matchedRun : live ? shell?.latestRun : undefined;
  const answer =
    receipt?.status === "answered" && projection
      ? workstreamReceiptAnswer(projection.projection, messageId)
      : "";
  const state =
    sent.status === "refused"
      ? gt`Couldn't send: ${{ reason: sent.reason ?? "Unknown reason" }}`
      : !live && (!projection || !messageId)
        ? gt`Sent`
        : run?.status === "failed" || run?.status === "cancelled" || run?.status === "interrupted"
          ? gt`Failed`
          : run?.status === "completed"
            ? gt`Finished`
            : run?.status === "running" || run?.status === "starting" || run?.status === "preparing"
              ? gt`Working`
              : run?.status === "queued"
                ? gt`Queued`
                : live && (!projection || !messageId) && shell?.runtime?.status === "running"
                  ? gt`Working`
                  : gt`Sent`;
  const title = shell?.title ?? receipt?.title ?? sent.threadId;
  const heading =
    receipt?.status === "refused"
      ? gt`Couldn't send: ${{ reason: receipt.why }}`
      : receipt?.status === "started"
        ? gt`Started ${{ title }}`
        : receipt?.status === "answered"
          ? gt`Answered here`
          : gt`Sent to ${{ title }}`;
  return (
    <section className="my-2 space-y-2 rounded-lg border bg-card p-3 text-sm">
      <div className="flex items-center gap-2">
        <strong className="min-w-0 flex-1">{heading}</strong>
        {ref ? (
          open ? (
            <Button size="sm" variant="ghost" onClick={() => open(ref)}>
              <T>Open</T>
            </Button>
          ) : (
            <Button
              size="sm"
              variant="ghost"
              render={<Link to="/$environmentId/$threadId" params={buildThreadRouteParams(ref)} />}
            >
              <T>Open</T>
            </Button>
          )
        ) : null}
        {dismiss ? (
          <Button size="sm" variant="ghost" onClick={dismiss}>
            <T>Dismiss</T>
          </Button>
        ) : null}
      </div>
      {receipt ? (
        receipt.status !== "refused" ? (
          <p className="text-xs text-muted-foreground">{receipt.why}</p>
        ) : null
      ) : (
        <p className="text-xs text-muted-foreground">
          {sent.forwardId ? gt`Sent as you wrote it` : gt`Written by the Workstream`}
        </p>
      )}
      {receipt?.status === "queued" ? (
        <p className="text-xs text-muted-foreground">
          <T>Queued behind its current turn</T>
        </p>
      ) : null}
      {sent.bestGuess ? (
        <p className="text-xs text-warning">
          <T>Best guess</T>
        </p>
      ) : null}
      <p className="line-clamp-2 whitespace-pre-wrap wrap-anywhere">{sent.text}</p>
      {receipt?.attachmentCount ? (
        <p className="text-xs text-muted-foreground">
          {gt`Attachments: ${{ count: receipt.attachmentCount }}`}
        </p>
      ) : null}
      {receipt?.status === "refused" ? null : (
        <p className="text-xs text-muted-foreground">{state}</p>
      )}
      {answer ? (
        <div className="line-clamp-4 border-l-2 pl-3">
          <ChatMarkdown text={answer} cwd={undefined} threadRef={ref ?? undefined} />
        </div>
      ) : null}
    </section>
  );
}

export function WorkstreamReceiptCard({
  receipt,
  dismiss,
  autoOpen = false,
  live = true,
}: {
  autoOpen?: boolean;
  live?: boolean;
  receipt: import("@t3tools/contracts").WorkstreamSendReceipt;
  dismiss: () => void;
}) {
  return (
    <WorkstreamSentCard
      receipt={receipt}
      dismiss={dismiss}
      live={live}
      sent={{
        ...(receipt.messageId ? { messageId: receipt.messageId } : {}),
        started: autoOpen,
        text: receipt.text,
        threadId: receipt.threadId ?? "",
        ...(receipt.environmentId ? { environmentId: receipt.environmentId } : {}),
        status: receipt.status === "refused" ? "refused" : "delivered",
        reason: receipt.why,
      }}
    />
  );
}
