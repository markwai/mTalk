import { useComposerDraftStore } from "../../composerDraftStore";
import { useWorkstreamThreadOpen } from "./chatContext";
import { prKey, visiblePrs } from "@t3tools/shared/mtalk/workstreamPlacement";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { useNavigate } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useState } from "react";
import { T, part, plural, useGT } from "gt-react";
import {
  reviewDraft,
  reviewDraftThread,
  threadKey,
  unattendedPrs,
  type Workstream,
} from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadPullRequestLink, WorkstreamThread } from "@t3tools/contracts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { readEnvironmentScope } from "../../state/session";
import { readEnvironment } from "../../state/environments";
import { useThreadActions } from "../../hooks/useThreadActions";
import { Button } from "../../components/ui/button";
import {
  Dialog,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "../../components/ui/dialog";
import { useWorkstreams } from "./hooks";
import { useWorkstreamWriteAccess, useWorkstreamAvailability } from "./availability";
import { ThreadLink, PrState } from "./Page";
import { PendingRequest } from "./Requests";
import { NewWorkstreamThread } from "./NewThread";

export function ThreadControls({ thread, name }: { thread: WorkstreamThread; name?: string }) {
  const openBeside = useWorkstreamThreadOpen();
  const { settleThread, unsettleThread } = useThreadActions();
  const a = useWorkstreamAvailability(thread.environmentId);
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const settle = async () => {
    setBusy(true);
    const result = await (thread.settledAt ? unsettleThread : settleThread)(
      scopeThreadRef(thread.environmentId, thread.threadId),
    );
    setBusy(false);
    setError(result._tag !== "Success");
  };
  return (
    <div className="flex flex-wrap gap-1" aria-description={a.reason ?? undefined}>
      {name ? (
        <Button
          size="sm"
          variant="ghost"
          disabled={!a.canOperate}
          onClick={() =>
            openBeside
              ? openBeside(scopeThreadRef(thread.environmentId, thread.threadId))
              : undefined
          }
        >
          <T>Message</T>
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="ghost"
        disabled={
          busy || !a.canOperate || (!thread.settledAt && (thread.working || thread.waiting))
        }
        onClick={() => {
          void settle();
        }}
      >
        {thread.settledAt ? gt`Reopen` : gt`Settle`}
      </Button>
      {a.reason ? <span className="text-xs text-muted-foreground">{a.reason}</span> : null}
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          <T>Could not change this thread. Open thread to check it.</T>
        </span>
      ) : null}
    </div>
  );
}
export function Moves({
  threads,
  name,
  compact = false,
}: {
  threads: readonly WorkstreamThread[];
  name?: string;
  compact?: boolean;
}) {
  const openBeside = useWorkstreamThreadOpen();
  const gt = useGT();
  const data = useWorkstreams();
  const pending = threads.filter(
    (t) =>
      !t.scheduled &&
      !t.settledAt &&
      !t.snoozed &&
      (t.waiting ||
        t.reply ||
        t.failed ||
        t.interrupted ||
        (!compact && !t.working && t.pullRequests.every((p) => p.snapshot?.state === "merged"))),
  );
  return (
    <div className="space-y-3">
      {pending.map((t) =>
        t.waiting ? (
          <PendingRequest key={`${threadKey(t)}:${t.pendingRequestId ?? ""}`} thread={t} />
        ) : (
          <div key={threadKey(t)} className="space-y-2 rounded-md bg-secondary p-3">
            <ThreadLink thread={t} />
            <p className="text-xs text-muted-foreground">
              {t.failed || t.interrupted
                ? gt`Stopped mid-run`
                : t.reply
                  ? gt`Finished and waiting for your reply`
                  : gt`Ready to settle`}
            </p>
            <blockquote className="border-l-2 pl-3 text-sm text-muted-foreground">
              {data.digests.find((d) => threadKey(d) === threadKey(t))?.lastAssistant
                ? searchableMessageSegments({
                    role: "assistant",
                    text: data.digests.find((d) => threadKey(d) === threadKey(t))!.lastAssistant,
                    streaming: false,
                  })?.join(" ")
                : null}
            </blockquote>
            {name ? (
              <div className="flex flex-wrap gap-2">
                {t.reply
                  ? data.briefs[name]?.replies
                      .find((r) => threadKey(r) === threadKey(t))
                      ?.suggestions.slice(0, 3)
                      .map((text) => (
                        <Button
                          key={text}
                          size="sm-multiline"
                          variant="outline"
                          onClick={() => {
                            const ref = scopeThreadRef(t.environmentId, t.threadId);
                            const store = useComposerDraftStore.getState();
                            const prior = store.getComposerDraft(ref)?.prompt ?? "";
                            store.setPrompt(ref, prior.trim() ? `${prior}\n\n${text}` : text);
                            openBeside?.(ref);
                          }}
                        >
                          {text}
                        </Button>
                      ))
                  : null}
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    openBeside ? openBeside(scopeThreadRef(t.environmentId, t.threadId)) : undefined
                  }
                >
                  <T>Reply…</T>
                </Button>
              </div>
            ) : null}
            {!compact ? <ThreadControls thread={t} {...(name ? { name } : {})} /> : null}
            {!compact ? (
              <ThreadLink thread={t}>
                <T>Open thread</T>
              </ThreadLink>
            ) : null}
          </div>
        ),
      )}
      {!pending.length ? (
        <p className="text-sm text-muted-foreground">
          <T>Nothing is waiting on you here.</T>
        </p>
      ) : null}
    </div>
  );
}
export function ReviewDraftButton({
  pr,
  workstream,
}: {
  pr: ThreadPullRequestLink;
  workstream?: Workstream;
}) {
  const data = useWorkstreams();
  const [creating, setCreating] = useState(false);
  const canWrite = useWorkstreamWriteAccess();
  const group =
    workstream ?? data.workstreams.find((w) => w.prs.some((p) => prKey(p) === prKey(pr)));
  const thread = reviewDraftThread(pr, group?.threads ?? data.threads);
  const access = useWorkstreamAvailability(thread?.environmentId ?? null);
  const open = useWorkstreamThreadOpen();
  const navigate = useNavigate();
  if (!canWrite) return null;
  return (
    <>
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          if (!thread || !access.canOperate) {
            setCreating(true);
            return;
          }
          const ref = scopeThreadRef(thread.environmentId, thread.threadId);
          const store = useComposerDraftStore.getState();
          store.setPrompt(ref, reviewDraft(pr, store.getComposerDraft(ref)?.prompt ?? ""));
          if (open) open(ref);
          else
            void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
        }}
      >
        <T>Draft review request</T>
      </Button>
      {creating ? (
        <NewWorkstreamThread
          workstream={{
            ...(group ? { name: group.name } : {}),
            threads: (group?.threads ?? data.threads).filter(
              (t) =>
                !t.excluded && !t.scheduled && visiblePrs(t).some((p) => prKey(p) === prKey(pr)),
            ),
          }}
          prompt={reviewDraft(pr, "")}
          close={() => setCreating(false)}
        />
      ) : null}
      <span className="text-xs text-muted-foreground">
        <T>Only fills a draft. Nothing is sent or changed on the PR.</T>
      </span>
    </>
  );
}
export function ReviewFollowUps() {
  const data = useWorkstreams();
  const prs = unattendedPrs(data.threads, data.accounts);
  return (
    <div className="space-y-2">
      {prs.map((p) => (
        <div key={p.url} className="flex flex-wrap items-center gap-2 text-sm">
          <a href={p.url} target="_blank" rel="noreferrer" className="flex-1">
            #{p.number} · {p.snapshot?.title}
          </a>
          <PrState pr={p} />
          <ReviewDraftButton pr={p} />
        </div>
      ))}
    </div>
  );
}
export function WorkstreamHeaderActions({ workstream }: { workstream: Workstream }) {
  const canWrite = useWorkstreamWriteAccess();
  const [create, setCreate] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [skipped, setSkipped] = useState<readonly WorkstreamThread[]>([]);
  const { settleThread } = useThreadActions();
  const gt = useGT();
  const settleable = workstream.threads.filter(
    (t) => !t.scheduled && !t.settledAt && t.automaticEligible && !t.working && !t.waiting,
  );
  const count = settleable.length;
  const settle = async () => {
    setBusy(true);
    const failures: WorkstreamThread[] = [];
    for (const t of settleable) {
      if (
        readEnvironment(t.environmentId)?.connection.phase !== "connected" ||
        !readEnvironmentScope(t.environmentId, AuthOrchestrationOperateScope)
      ) {
        failures.push(t);
        continue;
      }
      const result = await settleThread(scopeThreadRef(t.environmentId, t.threadId));
      if (result._tag !== "Success") failures.push(t);
    }
    setBusy(false);
    setSkipped(failures);
    if (!failures.length) setConfirm(false);
  };
  return (
    <>
      <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => setCreate(true)}>
        <T>New thread</T>
      </Button>
      <Button
        size="sm"
        variant="outline"
        disabled={!count || busy}
        onClick={() => {
          setSkipped([]);
          setConfirm(true);
        }}
      >
        <T>Settle all</T>
      </Button>
      {create ? (
        <NewWorkstreamThread workstream={workstream} close={() => setCreate(false)} />
      ) : null}
      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogPopup>
          <DialogTitle>
            {gt`${plural(
              { count },
              {
                one: part`Settle ${{ count }} thread?`,
                other: part`Settle ${{ count }} threads?`,
              },
            )}`}
          </DialogTitle>
          <DialogDescription>
            <T>
              Open PRs will stop being watched. Running threads, pending requests, queued messages
              and background work are skipped. Reopening does not restore watches.
            </T>
          </DialogDescription>
          {skipped.length ? (
            <div role="alert" className="py-3 text-sm">
              <p>
                <T>Skipped or failed:</T>
              </p>
              {skipped.map((t) => (
                <p key={threadKey(t)}>
                  <ThreadLink thread={t} />
                </p>
              ))}
            </div>
          ) : null}
          <DialogFooter>
            <Button
              disabled={busy || !count}
              onClick={() => {
                void settle();
              }}
            >
              <T>Settle idle threads</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </>
  );
}
