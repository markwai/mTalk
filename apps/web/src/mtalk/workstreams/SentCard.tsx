import { useAtomCommand } from "../../state/use-atom-command";
import { commands } from "./state";
import { useStableCallback } from "../../hooks/useStableCallback";
import { use, useEffect, useState } from "react";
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
  const [receipt, setReceipt] = useState<import("@t3tools/contracts").WorkstreamForward | null>(
    null,
  );
  const read = useStableCallback(useAtomCommand(commands.forwards, { reportFailure: false }));
  const origin = ctx.threadRef?.environmentId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the durable outbox receipt, rather than an unrelated member run, proves delivery across reloads
  useEffect(() => {
    const id = sent.forwardId;
    if (!id || !origin || (receipt?.id === id && receipt.status !== "pending")) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let delay = 2000;
    const refresh = async () => {
      const result = await read({ environmentId: origin, input: { id } });
      if (cancelled) return;
      const item = result._tag === "Success" ? result.value[0] : undefined;
      if (item) setReceipt(item);
      if (!item || item.status === "pending") {
        delay = Math.min(delay * 2, 30_000);
        timer = setTimeout(() => void refresh(), delay);
      }
    };
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [sent.forwardId, origin, read, receipt?.id, receipt?.status]);
  const delivered =
    !sent.forwardId || (receipt?.id === sent.forwardId && receipt.status === "delivered");
  const messageId = sent.forwardId ? `ws:forward:${sent.forwardId}` : sent.messageId;
  const run = projection?.projection.runs.find((r) => r.userMessageId === messageId);
  const state =
    receipt?.status === "failed"
      ? gt`Couldn't deliver: ${{ reason: receipt.reason ?? "Unknown reason" }}`
      : !delivered
        ? gt`Queued`
        : run?.status === "failed"
          ? gt`Failed`
          : run?.status === "completed"
            ? gt`Finished`
            : run?.status === "running"
              ? gt`Working`
              : run?.status === "queued"
                ? gt`Queued`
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
