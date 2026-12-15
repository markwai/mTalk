import { NewWorkstreamThread } from "./NewThread";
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
import { CommandId } from "@t3tools/contracts";
import { randomUUID } from "../../lib/utils";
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
  suggested,
  creating = false,
  moved,
  close,
}: {
  threads: readonly WorkstreamThread[];
  rename?: string;
  /** A suggested name to start from; the dialog then only offers saving. */
  suggested?: string;
  creating?: boolean;
  moved?: (name: string) => void;
  close: () => void;
}) {
  const data = useWorkstreams();
  const [operationId] = useState(() => CommandId.make(randomUUID()));
  const move = useWorkstreamMoves();
  const readAuthority = useAtomCommand(commands.briefRead, { reportFailure: false });
  const renameRecords = useAtomCommand(commands.rename, { reportFailure: false });
  const ids = useConnectedEnvironmentIds();
  const operable = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const [selectedKeys, setSelectedKeys] = useState(
    () => new Set(creating ? [] : threads.map(threadKey)),
  );
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const [newThread, setNewThread] = useState(false);
  const matches = creating
    ? threads.filter((t) =>
        `${t.title} ${t.project} ${t.branch ?? ""}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      )
    : threads;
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
  const [name, setName] = useState(rename ?? suggested ?? "");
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
    const moving = rename
      ? threads
      : retry && Object.is(target, retryName) && failed?.length
        ? failed
        : eligible;
    let missing: readonly Pick<WorkstreamThread, "environmentId" | "threadId" | "tags">[];
    let recordsMoved = true;
    if (rename && typeof target === "string" && target !== rename) {
      const result = await renameWorkstreamThreads(
        moving,
        { from: rename, to: target, merge: merging },
        {
          organizer: lead?.environmentId ?? data.organizer,
          available: async (id) =>
            (await readAuthority({ environmentId: id, input: { name: rename } }))._tag ===
            "Success",
          machines: ids.filter(
            (id) =>
              operable.has(id) &&
              !moving.some((t) => t.environmentId === id && t.automaticEligible === false),
          ),
          move,
          rename: async (id, input) => {
            return renameRecords({ environmentId: id, input: { ...input, operationId } });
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
            const next = dictionary(values);
            if (!merging || next[target] === undefined) {
              const value = next[rename];
              if (value !== undefined) next[target] = value;
            }
            delete next[rename];
            return next;
          };
          return {
            chat: relocate(s.chat),
            chatDrafts: relocate(s.chatDrafts),
            sendTargets: relocate(s.sendTargets),
            pendingSends: relocate(s.pendingSends),
            dismissedSends: dictionary<readonly string[]>(relocate(s.dismissedSends), {
              [target]: [
                ...new Set([
                  ...(s.dismissedSends[target] ?? []),
                  ...(s.dismissedSends[rename] ?? []),
                ]),
              ].slice(-100),
            }),
            dismissedUpdates: relocate(s.dismissedUpdates),
            tabs: relocate(s.tabs),
            panel: relocate(s.panel),
          };
        });
      }
      if (rename && typeof target === "string") void go(target);
      if (typeof target === "string") moved?.(target);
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
  if (newThread)
    return <NewWorkstreamThread workstream={{ name: name.trim(), threads: [] }} close={close} />;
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
        <DialogTitle>
          {creating
            ? gt`Create workstream`
            : rename
              ? gt`Rename workstream`
              : gt`Move to workstream`}
        </DialogTitle>
        <DialogDescription>
          {creating ? (
            gt`Choose related threads or start a draft. Settled threads stay settled.`
          ) : (
            <T>Names match exactly, including case. Only loaded threads change.</T>
          )}
        </DialogDescription>
        <div className="space-y-3 py-4">
          {creating && threads.length > 0 ? (
            <Input
              type="search"
              aria-label={gt`Search threads`}
              placeholder={gt`Search threads`}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setLimit(50);
              }}
            />
          ) : null}
          {!rename ? (
            <div className="max-h-64 space-y-2 overflow-auto">
              {creating ? (
                <p className="text-xs text-muted-foreground">{gt`Selected · ${{ count: selectedKeys.size }}`}</p>
              ) : null}
              {matches.slice(0, creating ? limit : matches.length).map((t) => {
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
                        {t.settledAt ? ` · ${gt`Settled`}` : ""}
                        {reason ? ` · ${reasonLabels[reason]}` : ""}
                      </span>
                    </span>
                  </label>
                );
              })}
              {creating && matches.length > limit ? (
                <Button size="sm" variant="ghost" onClick={() => setLimit((n) => n + 50)}>
                  <T>Show more</T>
                </Button>
              ) : null}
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
            placeholder={gt`New workstream name`}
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
          {!creating && !rename && suggested === undefined ? (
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
          {!creating && !rename && suggested === undefined ? (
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
          {creating && !selectedKeys.size ? (
            <Button
              disabled={busy || !validWorkstreamName(name.trim())}
              onClick={() => setNewThread(true)}
            >
              <T>Start a draft</T>
            </Button>
          ) : (
            <Button
              disabled={busy || !canMove || !validWorkstreamName(name)}
              onClick={() => {
                void apply(name, merge);
              }}
            >
              {merge ? gt`Merge` : creating ? gt`Create workstream` : gt`Save`}
            </Button>
          )}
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
