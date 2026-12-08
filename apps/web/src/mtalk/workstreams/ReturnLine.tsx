import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { useEffect, useState, type ReactNode } from "react";
import { T, useGT } from "gt-react";
import type { WorkstreamThread } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { Button } from "../../components/ui/button";
import { useAtomCommand } from "../../state/use-atom-command";
import { useStableCallback } from "../../hooks/useStableCallback";
import { pendingProjectionRead } from "./state";
import { ThreadLink } from "./Page";
import { ThreadControls } from "./Actions";
import { useWorkstreamThreadOpen } from "./chatContext";
export function WorkstreamReturnLine({
  thread,
  lastAssistant,
  actions,
}: {
  thread: WorkstreamThread;
  lastAssistant: string;
  actions?: ReactNode;
}) {
  const gt = useGT();
  const open = useWorkstreamThreadOpen();
  const [failedWords, setFailedWords] = useState<string | null>(null);
  const read = useStableCallback(useAtomCommand(pendingProjectionRead, { reportFailure: false }));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a failed run may have partial last words that the completed-run digest deliberately omits
  useEffect(() => {
    if (!thread.failed) return;
    let cancelled = false;
    void read({ environmentId: thread.environmentId, input: { threadId: thread.threadId } }).then(
      (result) => {
        if (!cancelled && result._tag === "Success")
          setFailedWords(
            result.value.messages.filter((m) => m.role === "assistant").at(-1)?.text ?? null,
          );
      },
    );
    return () => {
      cancelled = true;
    };
  }, [thread.environmentId, thread.threadId, thread.failed, read]);
  return (
    <div className="border-t px-3 py-2 text-sm">
      <ThreadLink thread={thread} /> · {thread.failed ? gt`Failed` : gt`Finished`}
      <p className="line-clamp-3 whitespace-pre-wrap text-xs text-muted-foreground">
        {searchableMessageSegments({
          role: "assistant",
          text: thread.failed ? (failedWords ?? lastAssistant) : lastAssistant,
          streaming: false,
        })?.join(" ")}
      </p>
      <div className="flex gap-2">
        <Button
          size="sm"
          variant="ghost"
          onClick={() => open?.(scopeThreadRef(thread.environmentId, thread.threadId))}
        >
          <T>Reply</T>
        </Button>
        <ThreadControls thread={thread} />
        {actions}
      </div>
    </div>
  );
}
