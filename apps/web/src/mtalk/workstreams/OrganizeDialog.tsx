import { composerDraftHasUserContent, useComposerDraftStore } from "../../composerDraftStore";
import { countPreparingComposerImages } from "../../components/chat/preparingComposerImages";
import { NewWorkstreamThread } from "./NewThread";
import { useWorkstreamDrafts } from "./actionState";
import { gatherIneligibleReason } from "./gather";
import {
  manualSelection,
  readWorkstreamTag,
  threadKey,
} from "@t3tools/client-runtime/mtalk/workstreams";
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

function chatDraftOwner(from: string, to: string) {
  const drafts = useWorkstreamDrafts.getState();
  const hasMessage = (name: string) => {
    const id = drafts.chatDrafts[name];
    return !!(
      drafts.chat[name] ||
      drafts.pendingSends[name] ||
      (id &&
        (composerDraftHasUserContent(useComposerDraftStore.getState().getComposerDraft(id)) ||
          countPreparingComposerImages(id)))
    );
  };
  if (hasMessage(from)) return hasMessage(to) ? "conflict" : "source";
  return hasMessage(to) || drafts.chatDrafts[to] || drafts.sendTargets[to] ? "target" : "source";
}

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
  const [selected, setSelected] = useState(
    () => new Map(creating ? [] : threads.map((t) => [threadKey(t), t] as const)),
  );
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(50);
  const [newThread, setNewThread] = useState(false);
  const reasonFor = (t: WorkstreamThread) =>
    gatherIneligibleReason(
      t,
      data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId),
    );
  const selection = creating
    ? manualSelection(
        selected,
        threads,
        (t) => ids.includes(t.environmentId) && operable.has(t.environmentId) && !reasonFor(t),
      )
    : null;
  const matches = selection
    ? threads.filter(
        (t) =>
          !selection.unavailable.has(threadKey(t)) &&
          `${t.title} ${t.project} ${t.branch ?? ""}`
            .toLowerCase()
            .includes(query.trim().toLowerCase()),
      )
    : threads;
  const rows = selection
    ? [...selection.unavailable.values(), ...matches.slice(0, limit)]
    : matches;
  const eligible =
    selection?.moving ?? threads.filter((t) => selected.has(threadKey(t)) && !reasonFor(t));
  const [lead] = useState(() =>
    rename ? data.workstreams.find((w) => w.name === rename)?.lead : null,
  );
  const canMove =
    (lead && ids.includes(lead.environmentId) && operable.has(lead.environmentId)) ||
    eligible.some((t) => ids.includes(t.environmentId) && operable.has(t.environmentId));
  const [draftConflict, setDraftConflict] = useState(false);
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
  const [failed, setFailed] = useState<{
    threads: readonly WorkstreamThread[];
    total: number;
  } | null>(null);
  const [retryMerge, setRetryMerge] = useState(false);
  const [retryName, setRetryName] = useState<string | null | undefined>(undefined);
  // `confirm` answers the merge prompt; `retry` repeats the last operation on its failed threads only.
  const apply = async (target: string | null | undefined, confirm = false, retry = false) => {
    if (selection?.unavailable.size) return;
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
    if (rename && target && target !== rename && chatDraftOwner(rename, target) === "conflict") {
      setDraftConflict(true);
      return;
    }
    setDraftConflict(false);
    setBusy(true);
    const moving = rename
      ? threads
      : retry && Object.is(target, retryName) && failed
        ? failed.threads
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
      if (recordsMoved && !missing.length) {
        const owner = chatDraftOwner(rename, target);
        if (owner === "conflict") {
          setBusy(false);
          setDraftConflict(true);
          return;
        }
        useWorkstreamDrafts.getState().renameWorkstream(rename, target, merging, owner);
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
      }
    } else missing = await move(moving, target);
    // Recorded after the await so edits made while it ran can't change what Retry repeats.
    setRetryName(target);
    setRetryMerge(merging);
    setRecordError(!recordsMoved);
    setBusy(false);
    if (!missing.length && recordsMoved) {
      if (rename && typeof target === "string") void go(target);
      if (typeof target === "string") moved?.(target);
      close();
    } else
      setFailed(
        missing.length
          ? {
              total: moving.length,
              threads: moving.filter((t) =>
                missing.some(
                  (m) => m.threadId === t.threadId && m.environmentId === t.environmentId,
                ),
              ),
            }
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
                <p className="text-xs text-muted-foreground">{gt`Selected · ${{ count: selected.size }}`}</p>
              ) : null}
              {rows.map((t) => {
                const key = threadKey(t);
                const unavailable = selection?.unavailable.has(key);
                const reason = unavailable ? "Unavailable thread" : reasonFor(t);
                const current = readWorkstreamTag(t.tags);
                return (
                  <label
                    key={key}
                    className={`flex items-center gap-2 text-sm ${unavailable ? "text-destructive" : reason ? "opacity-50" : ""}`}
                  >
                    <Checkbox
                      disabled={busy || (!!reason && !unavailable)}
                      checked={(!reason || !!unavailable) && selected.has(key)}
                      onCheckedChange={(checked) => {
                        setFailed(null);
                        setSelected((current) => {
                          const next = new Map(current);
                          if (checked) next.set(key, t);
                          else next.delete(key);
                          return next;
                        });
                      }}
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
              setDraftConflict(false);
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
                setDraftConflict(false);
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
                  setDraftConflict(false);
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
          {draftConflict ? (
            <p role="alert" className="text-sm text-destructive">
              <T>Both workstreams have unsent messages. Send or clear one before merging.</T>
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
              <p>{gt`Changed ${{ count: failed.total - failed.threads.length }} of ${{ total: failed.total }} threads. These failed:`}</p>
              {failed.threads.map((t) => (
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
          {selection?.draft ? (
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
