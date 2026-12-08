import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { orchestrationEnvironment } from "../../state/orchestration";
import { CommandId } from "@t3tools/contracts";
import { randomUUID } from "../../lib/utils";
import { useWorkstreamDrafts } from "./actionState";
import { gatherIneligibleReason } from "./gather";
import { readWorkstreamTag, threadKey } from "@t3tools/client-runtime/mtalk/workstreams";
import { Checkbox } from "../../components/ui/checkbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { commands, useWorkstreamState } from "./state";
import { dictionary } from "./dictionary";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useWorkstreamNavigation } from "./Chrome";
import { useWorkstreamAvailability } from "./availability";
import { useState } from "react";
import { T, useGT } from "gt-react";
import type { WorkstreamThread } from "@t3tools/contracts";
import { validWorkstreamName } from "@t3tools/client-runtime/mtalk/workstreams";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Button } from "../../components/ui/button";
import { useWorkstreamMoves } from "./operations";
import { renameWorkstreamThreads, renameMerge } from "./operations.logic";
import { useWorkstreams } from "./hooks";
export function OrganizeDialog({
  threads,
  rename,
  close,
}: {
  threads: readonly WorkstreamThread[];
  rename?: string;
  close: () => void;
}) {
  const data = useWorkstreams();
  const dispatch = useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  const move = useWorkstreamMoves();
  const renameRecords = useAtomCommand(commands.rename, { reportFailure: false });
  const ids = useConnectedEnvironmentIds();
  const operable = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const [selectedKeys, setSelectedKeys] = useState(() => new Set(threads.map(threadKey)));
  const eligible = threads.filter(
    (t) =>
      selectedKeys.has(threadKey(t)) &&
      !gatherIneligibleReason(
        t,
        data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId),
      ),
  );
  const [lead] = useState(() =>
    rename ? data.workstreams.find((w) => w.name === rename)?.lead : null,
  );
  const canMove =
    (lead && ids.includes(lead.environmentId) && operable.has(lead.environmentId)) ||
    eligible.some((t) => ids.includes(t.environmentId) && operable.has(t.environmentId));
  const [recordError, setRecordError] = useState(false);
  const go = useWorkstreamNavigation();
  const gt = useGT();
  const reasonLabels = {
    "Workstream chat": gt`Workstream chat`,
    Archived: gt`Archived`,
    Scheduled: gt`Scheduled`,
    "Workflow run": gt`Workflow run`,
    Delegated: gt`Delegated`,
    "Side chat": gt`Side chat`,
    Subagent: gt`Subagent`,
    "Unavailable thread": gt`Unavailable thread`,
    "Offline or read only": gt`Offline or read only`,
  };
  const [name, setName] = useState(rename ?? "");
  const [merge, setMerge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<readonly WorkstreamThread[] | null>(null);
  const [retryMerge, setRetryMerge] = useState(false);
  const [retryName, setRetryName] = useState<string | null | undefined>(undefined);
  // `confirm` answers the merge prompt; `retry` repeats the last operation on its failed threads only.
  const apply = async (target: string | null | undefined, confirm = false, retry = false) => {
    target = typeof target === "string" ? target.trim() : target;
    if (typeof target === "string" && !validWorkstreamName(target)) return;
    const merging = renameMerge(
      target,
      confirm,
      retry ? { name: retryName, merge: retryMerge } : { name: undefined, merge: false },
      data.workstreams.some((w) => w.name === target && w.name !== rename),
    );
    if (
      rename &&
      target !== rename &&
      data.workstreams.some((w) => w.name === target) &&
      !confirm
    ) {
      setMerge(true);
      return;
    }
    setBusy(true);
    const moving = retry && Object.is(target, retryName) && failed?.length ? failed : eligible;
    let missing: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">[];
    let recordsMoved = true;
    if (rename && typeof target === "string" && target !== rename) {
      const result = await renameWorkstreamThreads(
        moving,
        { from: rename, to: target, merge: merging },
        {
          organizer: data.organizer,
          machines: [...data.machineStatuses.keys()].filter(
            (id) => ids.includes(id) && operable.has(id),
          ),
          move,
          rename: async (id, input) => {
            if (id === data.organizer && lead) {
              if (!ids.includes(lead.environmentId) || !operable.has(lead.environmentId))
                return { _tag: "Failure" };
              if (input.merge) {
                const archived = await dispatch({
                  environmentId: lead.environmentId,
                  input: {
                    type: "thread.archive",
                    commandId: CommandId.make(randomUUID()),
                    threadId: lead.threadId,
                  },
                });
                if (archived._tag !== "Success") return archived;
              } else {
                const titled = await dispatch({
                  environmentId: lead.environmentId,
                  input: {
                    type: "thread.metadata.update",
                    commandId: CommandId.make(randomUUID()),
                    threadId: lead.threadId,
                    title: input.to,
                  },
                });
                if (titled._tag !== "Success") return titled;
                for (const [tag, tagged] of [
                  [`ws-lead:${input.to}`, true],
                  [`ws-lead:${input.from}`, false],
                ] as const) {
                  const result = await dispatch({
                    environmentId: lead.environmentId,
                    input: {
                      type: "thread.tag.set",
                      commandId: CommandId.make(randomUUID()),
                      threadId: lead.threadId,
                      tag,
                      tagged,
                    },
                  });
                  if (result._tag !== "Success") return result;
                }
              }
            }
            return renameRecords({ environmentId: id, input });
          },
        },
      );
      missing = result.missing;
      recordsMoved = !result.recordError;
      if (recordsMoved && !missing.length)
        useWorkstreamState.setState((s) => {
          const briefs = dictionary(s.briefs);
          const goals = dictionary(s.goals);
          if (!merging || !briefs[target]) {
            briefs[target] = briefs[rename] ? { ...briefs[rename]!, name: target } : null;
          }
          if (!merging || !goals[target]) goals[target] = goals[rename] ?? null;
          delete briefs[rename];
          delete goals[rename];
          const briefMissing = new Map(s.briefMissing);
          const sourceMissing = briefMissing.get(rename);
          briefMissing.delete(rename);
          if (briefs[target]) briefMissing.delete(target);
          else if (!merging && sourceMissing !== undefined) briefMissing.set(target, sourceMissing);
          return { briefs, goals, briefMissing };
        });
    } else missing = await move(moving, target);
    // Recorded after the await so edits made while it ran can't change what Retry repeats.
    setRetryName(target);
    setRetryMerge(merging);
    setRecordError(!recordsMoved);
    setBusy(false);
    if (!missing.length && recordsMoved) {
      if (rename && typeof target === "string" && target !== rename) {
        useWorkstreamDrafts.setState((s) => {
          const relocate = <A,>(values: Record<string, A>) => {
            const next = { ...values };
            if (!merging || next[target] === undefined) {
              const value = next[rename];
              if (value !== undefined) next[target] = value;
            }
            delete next[rename];
            return next;
          };
          return {
            ask: relocate(s.ask),
            text: relocate(s.text),
            targets: relocate(s.targets),
            tabs: relocate(s.tabs),
            panel: relocate(s.panel),
          };
        });
      }
      if (rename && typeof target === "string") void go(target);
      close();
    } else
      setFailed(
        missing.length
          ? threads.filter((t) =>
              missing.some((m) => m.threadId === t.threadId && m.environmentId === t.environmentId),
            )
          : null,
      );
  };
  const similar = data.workstreams.find(
    (w) => w.name.toLowerCase() === name.trim().toLowerCase() && w.name !== name,
  );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogTitle>{rename ? gt`Rename workstream` : gt`Move to workstream`}</DialogTitle>
        <DialogDescription>
          <T>Names match exactly, including case. Only loaded threads change.</T>
        </DialogDescription>
        <div className="space-y-3 py-4">
          {!rename ? (
            <div className="max-h-64 space-y-2 overflow-auto">
              {threads.map((t) => {
                const reason = gatherIneligibleReason(
                  t,
                  data.shells.find(
                    (s) => s.environmentId === t.environmentId && s.id === t.threadId,
                  ),
                );
                const current = readWorkstreamTag(t.tags);
                return (
                  <label
                    key={threadKey(t)}
                    className={`flex items-center gap-2 text-sm ${reason ? "opacity-50" : ""}`}
                  >
                    <Checkbox
                      disabled={!!reason || busy}
                      checked={!reason && selectedKeys.has(threadKey(t))}
                      onCheckedChange={(checked) =>
                        setSelectedKeys((keys) => {
                          const next = new Set(keys);
                          if (checked) next.add(threadKey(t));
                          else next.delete(threadKey(t));
                          return next;
                        })
                      }
                    />
                    <span>
                      {t.title}
                      <span className="block text-xs text-muted-foreground">
                        {typeof current === "string" ? current : gt`Ungrouped`}
                        {reason ? ` · ${reasonLabels[reason]}` : ""}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
          ) : null}
          {!rename ? (
            <div className="flex flex-wrap gap-2">
              {data.workstreams.map((w) => (
                <Button key={w.name} size="sm" variant="outline" onClick={() => setName(w.name)}>
                  {w.name}
                </Button>
              ))}
            </div>
          ) : null}
          {eligible.some(
            (t) =>
              typeof readWorkstreamTag(t.tags) === "string" &&
              readWorkstreamTag(t.tags) !== name.trim(),
          ) ? (
            <p className="text-xs text-muted-foreground">{gt`Workstreams losing threads: ${{ names: [...new Set(eligible.map((t) => readWorkstreamTag(t.tags)).filter((n) => typeof n === "string" && n !== name.trim()))].join(", ") }}`}</p>
          ) : null}
          <Input
            aria-label={gt`Workstream name`}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setRecordError(false);
              setRetryName(undefined);
              setRetryMerge(false);
              setMerge(false);
              setFailed(null);
            }}
            maxLength={60}
          />
          {!validWorkstreamName(name) && name ? (
            <p className="text-xs text-destructive">
              <T>
                Use 1–60 characters, with no line breaks or / \ ? # %. The names “-”, “ungrouped”,
                “.” and “..” are reserved.
              </T>
            </p>
          ) : null}
          {similar ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setName(similar.name);
                setRecordError(false);
                setRetryName(undefined);
                setRetryMerge(false);
                setFailed(null);
                setMerge(false);
              }}
            >
              {similar.name}
            </Button>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {data.workstreams.map((w) => (
              <Button
                key={w.name}
                variant="outline"
                size="sm"
                onClick={() => {
                  setName(w.name);
                  setRecordError(false);
                  setRetryName(undefined);
                  setRetryMerge(false);
                  setFailed(null);
                  setMerge(false);
                }}
              >
                {w.name}
              </Button>
            ))}
          </div>
          {merge ? (
            <p>
              <T>Merge into this workstream? Move threads back by hand to undo.</T>
            </p>
          ) : null}
          {recordError ? (
            <div role="alert">
              <T>Couldn’t move the saved brief. Retry to finish renaming.</T>
              <Button
                disabled={busy || !canMove}
                onClick={() => {
                  void apply(retryName, true, true);
                }}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}
          {failed ? (
            <div role="alert">
              <p>{gt`Changed ${{ count: threads.length - failed.length }} of ${{ total: threads.length }} threads. These failed:`}</p>
              {failed.map((t) => (
                <MoveFailure key={`${t.environmentId}:${t.threadId}`} thread={t} />
              ))}
              <Button
                disabled={busy || !canMove}
                onClick={() => {
                  void apply(retryName, true, true);
                }}
              >
                <T>Retry</T>
              </Button>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          {!rename ? (
            <Button
              variant="outline"
              disabled={busy || !canMove}
              onClick={() => {
                setFailed(null);
                void apply(null);
              }}
            >
              <T>Remove from workstream</T>
            </Button>
          ) : null}
          {!rename ? (
            <Button
              variant="outline"
              disabled={busy || !canMove}
              onClick={() => {
                void apply(undefined);
              }}
            >
              <T>Let the rules place it</T>
            </Button>
          ) : null}
          <Button
            disabled={busy || !canMove || !validWorkstreamName(name)}
            onClick={() => {
              void apply(name, merge);
            }}
          >
            {merge ? gt`Merge` : gt`Save`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function MoveFailure({ thread }: { thread: WorkstreamThread }) {
  const a = useWorkstreamAvailability(thread.environmentId);
  return (
    <p>
      {thread.title} · {a.label} · {a.reason}
    </p>
  );
}
