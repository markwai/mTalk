import { useAtomCommand } from "../../state/use-atom-command";
import { commands } from "./state";
import { useStableCallback } from "../../hooks/useStableCallback";
import { use, useEffect, useState } from "react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { WorkstreamSend } from "@t3tools/shared/mtalk/workstreamChat";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { T, useGT } from "gt-react";
import { useQuietThreadShell } from "../../state/entities";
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
  const open = useWorkstreamThreadOpen();
  const gt = useGT();
  const [deliveredId, setDeliveredId] = useState<string | null>(null);
  const read = useStableCallback(useAtomCommand(commands.forwards, { reportFailure: false }));
  const origin = ctx.threadRef?.environmentId;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the durable outbox receipt, rather than an unrelated member run, proves delivery across reloads
  useEffect(() => {
    const id = sent.forwardId;
    if (!id || !origin || deliveredId === id) return;
    let cancelled = false;
    const refresh = async () => {
      const result = await read({ environmentId: origin, input: { id } });
      if (!cancelled && result._tag === "Success" && result.value[0]?.delivered) setDeliveredId(id);
    };
    void refresh();
    const timer = setInterval(() => {
      void refresh();
    }, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [sent.forwardId, origin, read, deliveredId]);
  const delivered = !sent.forwardId || deliveredId === sent.forwardId;
  const state =
    shell?.hasPendingApprovals || shell?.hasPendingUserInput
      ? gt`Asking you`
      : shell?.runtime?.lastError || shell?.latestRun?.status === "failed"
        ? gt`Failed`
        : shell?.latestRun?.status === "running"
          ? gt`Working`
          : shell?.latestRun?.status === "completed"
            ? gt`Finished`
            : gt`Queued behind its run`;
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
      {sent.bestGuess ? (
        <p className="text-xs text-warning">
          <T>Best guess</T>
        </p>
      ) : null}
      <p className="whitespace-pre-wrap wrap-anywhere">{sent.text}</p>
      <p className="text-xs text-muted-foreground">
        {delivered ? state : gt`Waiting for delivery`}
      </p>
    </section>
  );
}
