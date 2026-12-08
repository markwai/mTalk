import { use, useEffect, useRef } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { WorkstreamSend } from "@t3tools/shared/mtalk/workstreamChat";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { T, useGT } from "gt-react";
import { useQuietThreadShell, useQuietThreadProjection } from "../../state/entities";
import { TimelineRowCtx } from "../../components/chat/timelineRowContext";
import { useWorkstreamThreadOpen } from "./chatContext";
import { Button } from "../../components/ui/button";
import { Link } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../../threadRoutes";
export function WorkstreamSentCard({ sent }: { sent: WorkstreamSend }) {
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
  const run =
    projection?.projection.runs.find((r) => r.userMessageId === messageId) ?? shell?.latestRun;
  const state =
    sent.status === "refused"
      ? gt`Couldn't send: ${{ reason: sent.reason ?? "Unknown reason" }}`
      : run?.status === "failed" || run?.status === "cancelled" || run?.status === "interrupted"
        ? gt`Failed`
        : run?.status === "completed"
          ? gt`Finished`
          : run?.status === "running" || run?.status === "starting" || run?.status === "preparing"
            ? gt`Working`
            : run?.status === "queued"
              ? gt`Queued`
              : shell?.runtime?.status === "running"
                ? gt`Working`
                : gt`Sent`;
  return (
    <section className="my-2 space-y-2 rounded-lg border bg-card p-3 text-sm">
      <div className="flex items-center justify-between gap-2">
        <strong>{gt`Sent to ${{ title: shell?.title ?? sent.threadId }}`}</strong>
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
      </div>
      <p className="text-xs text-muted-foreground">
        {sent.forwardId ? gt`Sent as you wrote it` : gt`Written by the Workstream`}
      </p>
      {sent.bestGuess ? (
        <p className="text-xs text-warning">
          <T>Best guess</T>
        </p>
      ) : null}
      <p className="whitespace-pre-wrap wrap-anywhere">{sent.text}</p>
      <p className="text-xs text-muted-foreground">{state}</p>
    </section>
  );
}
