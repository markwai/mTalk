import { useAtomValue } from "@effect/atom-react";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useComposerDraftStore } from "../../composerDraftStore";
import { ReplyAge } from "./RelativeAge";
import {
  pruneWorkstreamTabs,
  workstreamSendPayload,
  workstreamSendIdentity,
  recoveredWorkstreamSend,
  type PendingWorkstreamSend,
} from "./chatState.logic";
import { dictionary } from "./dictionary";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useConnectedEnvironmentIds } from "../../state/environments";
import { useEnvironmentsWithScope } from "../../state/session";
import { useEffect, useState, useRef, type ReactNode } from "react";
import { WorkstreamFullThreadContext, WorkstreamThreadOpenContext } from "./chatContext";
import { linkedThreadRouteParams } from "../../linkedThreadSurface";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useGT, T } from "gt-react";
import type {
  ScopedThreadRef,
  WorkstreamSendReceipt,
  WorkstreamSendTarget,
} from "@t3tools/contracts";
import { threadKey, type Workstream } from "@t3tools/client-runtime/mtalk/workstreams";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import ChatView from "../../components/ChatView";
import WorkflowThreadPane from "../../components/workflows/WorkflowThreadPane";
import { ComposerHandleContext } from "../../composerHandleContext";
import { BackgroundThreadContext } from "../../components/chat/backgroundThread";
import { Button } from "../../components/ui/button";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectPopup,
  SelectItem,
} from "../../components/ui/select";
import { useProjects } from "../../state/entities";
import { WorkstreamReceiptCard } from "./SentCard";
import { useScratchProject } from "../../hooks/useScratchProject";
import { useAtomCommand } from "../../state/use-atom-command";
import { useWorkstreamAvailability } from "./availability";
import { newDraftId, newThreadId, newMessageId } from "../../lib/utils";
import { useWorkstreams } from "./hooks";
import { commands } from "./state";
import { WorkstreamChatLayout } from "./ChatLayout";
import { useWorkstreamDrafts } from "./actionState";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { useNavigate } from "@tanstack/react-router";
import { buildThreadRouteParams } from "../../threadRoutes";

// Sends still awaiting their response in this page session; a remount must not "recover" them.
const sendsInFlight = new Set<string>();

export function WorkstreamChat({
  workstream: w,
  overview,
}: {
  workstream: Workstream;
  overview: ReactNode;
}) {
  const data = useWorkstreams();
  const gt = useGT();
  const navigate = useNavigate();
  const lead = w.lead;
  const ids = useConnectedEnvironmentIds();
  const permitted = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const machine =
    lead?.environmentId ??
    data.organizer ??
    [...ids].sort().find((id) => permitted.has(id) && data.machineStatuses.has(id)) ??
    [...ids].sort().find((id) => data.machineStatuses.has(id)) ??
    null;
  const access = useWorkstreamAvailability(machine);
  const linked = useLinkedEnvironments(machine);
  const view = useWorkstreamDrafts();
  const loaded = useAtomValue(liveShellEnvironmentIdsAtom);
  const savedTabs = view.tabs[w.name] ?? [];
  // Tabs opened on purpose this session (links, refusal cards, new threads) skip the membership
  // check; saved tabs from earlier sessions are pruned once their machine proves them gone.
  const [openedHere, setOpenedHere] = useState(() => new Set<string>());
  const tabs = data.environments.isReady
    ? pruneWorkstreamTabs(
        savedTabs,
        data.environments.presentationById,
        loaded,
        w.threads,
        openedHere,
      )
    : savedTabs;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retire saved references once authoritative machine state proves they no longer belong here
  useEffect(() => {
    if (tabs.length === savedTabs.length) return;
    useWorkstreamDrafts.setState((s) => ({
      tabs: dictionary<readonly ScopedThreadRef[]>(s.tabs, { [w.name]: tabs }),
      panel: dictionary(s.panel, {
        [w.name]: tabs.some((t) => threadKey(t) === s.panel[w.name])
          ? s.panel[w.name]!
          : "overview",
      }),
    }));
  }, [tabs, savedTabs, w.name]);
  const setTabs = (
    next:
      | readonly ScopedThreadRef[]
      | ((current: readonly ScopedThreadRef[]) => readonly ScopedThreadRef[]),
  ) =>
    useWorkstreamDrafts.setState((s) => ({
      tabs: dictionary(s.tabs, {
        [w.name]: typeof next === "function" ? next(s.tabs[w.name] ?? []) : next,
      }),
    }));
  const selected = view.panel[w.name] ?? "overview";
  const select = (key: string) =>
    useWorkstreamDrafts.setState((s) => ({ panel: dictionary(s.panel, { [w.name]: key }) }));
  const open = (ref: ScopedThreadRef) => {
    setOpenedHere((current) => new Set([...current, threadKey(ref)]));
    setTabs((current) =>
      current.some((t) => threadKey(t) === threadKey(ref)) ? current : [...current, ref],
    );
    select(threadKey(ref));
  };
  const [error, setError] = useState(false);
  const [receipts, setReceipts] = useState<readonly WorkstreamSendReceipt[]>([]);
  const [pending, setPending] = useState<{
    sendId: string;
    text: string;
    previews: readonly string[];
  } | null>(null);
  const [showMore, setShowMore] = useState(false);
  const [justStarted, setJustStarted] = useState(() => new Set<string>());
  const [startedHere, setStartedHere] = useState<string | null>(null);
  const scratch = useScratchProject();
  const projects = useProjects();
  const snapshot = useAtomCommand(commands.snapshot, { reportFailure: false });
  const send = useAtomCommand(commands.send, { reportFailure: false });
  const sends = useAtomCommand(commands.sends, { reportFailure: false });
  const leadShell = lead
    ? data.shells.find((s) => s.environmentId === lead.environmentId && s.id === lead.threadId)
    : null;
  const draftId = view.chatDrafts[w.name];
  const draft = useComposerDraftStore((s) => (draftId ? s.getDraftThread(draftId) : null));
  const localProjects = w.threads.flatMap((t) => {
    const shell = data.shells.find((s) => s.environmentId === machine && s.id === t.threadId);
    return t.environmentId === machine && shell ? [shell.projectId] : [];
  });
  const mainProjectId = localProjects.toSorted(
    (a, b) =>
      localProjects.filter((id) => id === b).length - localProjects.filter((id) => id === a).length,
  )[0];
  const draftReady = !!draft && draft.environmentId === machine;
  const [projectFailed, setProjectFailed] = useState(false);
  const initializeDraft = useStableCallback(async () => {
    if (!machine || !access.canOperate || draftReady) return;
    const project =
      projects.find((p) => p.environmentId === machine && p.id === mainProjectId) ??
      (await scratch.openScratchProject(machine));
    setProjectFailed(!project);
    if (!project) return;
    const store = useComposerDraftStore.getState();
    const id = useWorkstreamDrafts.getState().chatDrafts[w.name] ?? newDraftId();
    store.setLogicalProjectDraftThreadId(
      `workstream:${machine}:${w.name}`,
      scopeProjectRef(machine, project.id),
      id,
      {
        threadId: store.getDraftThread(id)?.threadId ?? newThreadId(),
        environmentSelection: "manual",
        envMode: "local",
        runtimeMode: "full-access",
      },
    );
    const oldText = useWorkstreamDrafts.getState().chat[w.name];
    if (oldText && !store.getComposerDraft(id)?.prompt) store.setPrompt(id, oldText);
    useWorkstreamDrafts.setState((s) => ({
      chatDrafts: dictionary(s.chatDrafts, { [w.name]: id }),
      chat: dictionary(s.chat, { [w.name]: "" }),
    }));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- bind the persisted local composer to the server's project catalog, without creating a server thread
  useEffect(() => {
    if (!machine || !access.canOperate || draftReady) return;
    void initializeDraft();
  }, [machine, access.canOperate, draftReady, initializeDraft]);
  const savedTarget = view.sendTargets[w.name] ?? { type: "auto" as const };
  const eligible = w.threads.filter(
    (t) => t.environmentId === machine && !t.settledAt && !t.snoozed && !t.waiting,
  );
  // A thread started here may not be a member yet; once it is, it resets like any other.
  const awaitingMember =
    savedTarget.type === "thread" &&
    justStarted.has(savedTarget.threadId) &&
    !w.threads.some((t) => t.environmentId === machine && t.threadId === savedTarget.threadId);
  const arrived = [...justStarted].filter((id) =>
    w.threads.some((t) => t.environmentId === machine && t.threadId === id),
  );
  // Once a started thread shows up as a member, it resets like any other (even if it later leaves).
  if (arrived.length)
    setJustStarted((current) => new Set([...current].filter((id) => !arrived.includes(id))));
  const target =
    savedTarget.type === "thread" &&
    !awaitingMember &&
    !eligible.some((t) => t.threadId === savedTarget.threadId)
      ? { type: "auto" as const }
      : savedTarget;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- authoritative member state invalidates a persisted delivery target
  useEffect(() => {
    if (
      data.environments.isReady &&
      machine &&
      loaded.has(machine) &&
      savedTarget.type === "thread" &&
      target.type === "auto" &&
      (!w.threads.some((t) => t.environmentId === machine && t.threadId === savedTarget.threadId) ||
        w.threads.some(
          (t) =>
            t.environmentId === machine &&
            t.threadId === savedTarget.threadId &&
            (t.settledAt || t.snoozed),
        ))
    )
      useWorkstreamDrafts.setState((s) => ({
        sendTargets: dictionary<WorkstreamSendTarget>(s.sendTargets, { [w.name]: target }),
      }));
  }, [data.environments.isReady, machine, loaded, savedTarget, target, w.name, w.threads]);
  const [recoverSendId] = useState(
    () => useWorkstreamDrafts.getState().pendingSends[w.name]?.sendId,
  );
  const recovered = useRef(false);
  const [lostAttachments, setLostAttachments] = useState(false);
  const readReceipts = useStableCallback(async () => {
    if (!machine) return;
    const result = await sends({ environmentId: machine, input: { name: w.name } });
    if (result._tag === "Success") {
      if (draftId && !recovered.current) {
        recovered.current = true;
        const unresolved = useWorkstreamDrafts.getState().pendingSends[w.name];
        if (
          unresolved &&
          unresolved.sendId === recoverSendId &&
          !sendsInFlight.has(unresolved.sendId)
        ) {
          const receipt = result.value.find((r) => r.sendId === unresolved.sendId);
          if (receipt && receipt.status !== "refused") {
            useWorkstreamDrafts.setState((s) => ({
              pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
                [w.name]: null,
              }),
            }));
          } else if (receipt) {
            // Refused: give the full text back (the receipt keeps only a preview); a retry is a new send.
            const store = useComposerDraftStore.getState();
            if (!store.getComposerDraft(draftId)?.prompt) {
              setLostAttachments(unresolved.attachmentCount > 0);
              store.setPrompt(draftId, unresolved.text ?? "");
            }
            useWorkstreamDrafts.setState((s) => ({
              pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
                [w.name]: null,
              }),
            }));
          } else {
            const store = useComposerDraftStore.getState();
            const current = store.getComposerDraft(draftId)?.prompt ?? "";
            // An earlier failed send may already have restored this text; recover its identity too.
            if (!current || current === unresolved.text) {
              setLostAttachments(unresolved.attachmentCount > 0);
              if (!current) store.setPrompt(draftId, unresolved.text ?? "");
              useWorkstreamDrafts.setState((s) => ({
                pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
                  [w.name]: recoveredWorkstreamSend(unresolved),
                }),
              }));
            }
          }
        }
      }
      setReceipts((current) =>
        [
          ...new Map(
            [...result.value, ...current.filter((r) => r.name === w.name)].map((r) => [
              r.sendId,
              r,
            ]),
          ).values(),
        ]
          .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt))
          .slice(0, 10),
      );
    }
  });
  const activity =
    `${leadShell?.updatedAt}:${JSON.stringify(leadShell?.latestRun)}|` +
    w.threads.map((t) => `${threadKey(t)}:${t.updatedAt}:${t.messageCount}`).join("|");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh durable receipts when server member activity changes, with no polling
  useEffect(() => {
    void readReceipts();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- member activity, identity and machine changes invalidate the server receipts read by this stable callback
  }, [machine, w.name, activity, draftId, readReceipts]);
  const refresh = useStableCallback(async () => {
    if (!machine) return false;
    const result = await snapshot({
      environmentId: machine,
      input: {
        name: w.name,
        ...(lead ? { leadThreadId: lead.threadId } : {}),
        goal: data.goals[w.name] ?? data.briefs[w.name]?.goal ?? "",
        members: w.threads.slice(0, 300).map((t) => {
          const d = data.digests.find((d) => threadKey(d) === threadKey(t));
          const env = data.environments.presentationById.get(t.environmentId);
          return {
            environmentId: t.environmentId,
            threadId: t.threadId,
            title: t.title,
            projectId:
              data.shells.find((s) => s.environmentId === t.environmentId && s.id === t.threadId)
                ?.projectId ?? null,
            machine: env?.entry.target.label ?? "",
            updatedAt: t.updatedAt,
            reply: t.reply,
            branch: t.branch,
            prs: t.pullRequests.map((p) => p.number),
            state: t.settledAt
              ? "settled"
              : t.snoozed
                ? "snoozed"
                : t.waiting
                  ? "awaiting approval or question"
                  : t.failed
                    ? "failed"
                    : t.working
                      ? "working"
                      : "idle",
            lastUser: d?.lastUser ?? "",
            lastAssistant: d?.lastAssistant ?? "",
            reachable:
              (t.environmentId === machine || linked.has(t.environmentId)) &&
              env?.connection.phase === "connected" &&
              t.automaticEligible !== false,
          };
        }),
        prs: w.lanes
          .filter(
            (l, index, lanes) =>
              l.pr?.snapshot && lanes.findIndex((other) => other.key === l.key) === index,
          )
          .flatMap((l) =>
            l.pr
              ? [
                  {
                    number: l.pr.number,
                    title: l.title.slice(0, 120),
                    status: l.phase?.kind ?? l.tone,
                  },
                ]
              : [],
          )
          .slice(0, 40),
      },
    });
    setError(result._tag !== "Success");
    return result._tag === "Success";
  });
  const redirectSend: NonNullable<
    Parameters<
      typeof import("../../components/chat/useComposerSend").useComposerSend
    >[0]["redirectSend"]
  > = async (message) => {
    if (!machine || !access.canOperate || !draft) return false;
    const draftModel = draftId
      ? useComposerDraftStore.getState().getComposerDraft(draftId)?.modelSelectionByProvider[
          message.modelSelection.instanceId
        ]
      : undefined;
    const {
      identity,
      target: sendTarget,
      modelSelection,
      runtimeMode,
    } = workstreamSendPayload(
      {
        pending: useWorkstreamDrafts.getState().pendingSends[w.name],
        target,
        text: message.text,
        attachments: message.composerAttachments,
        modelSelection: message.modelSelection,
        ...(draftModel ? { draftModel } : {}),
        runtimeMode: message.runtimeMode,
        ...(lead ? { leadThreadId: lead.threadId } : {}),
      },
      newMessageId,
    );
    const { sendId } = identity;
    useWorkstreamDrafts.setState((s) => ({
      pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
        [w.name]: identity,
      }),
    }));
    setPending({ sendId, text: message.text, previews: message.previews });
    sendsInFlight.add(sendId);
    try {
      if (!(await refresh())) {
        setPending(null);
        return false;
      }
      const fallback =
        target.type === "thread"
          ? null
          : (projects.find((p) => p.environmentId === machine && p.isScratch) ??
            (await scratch.openScratchProject(machine)));
      const result = await send({
        environmentId: machine,
        input: {
          name: w.name,
          sendId,
          target: sendTarget,
          message: {
            text: message.text,
            attachments: message.attachments,
            ...(message.context ? { context: message.context } : {}),
          },
          ...(modelSelection ? { modelSelection } : {}),
          ...(runtimeMode ? { runtimeMode } : {}),
          projectId: mainProjectId ?? draft.projectId,
          ...(fallback ? { scratchProjectId: fallback.id } : {}),
        },
      });
      setPending(null);
      setError(result._tag !== "Success");
      if (result._tag !== "Success") return false;
      const receipt = result.value;
      setReceipts((current) =>
        [receipt, ...current.filter((r) => r.sendId !== sendId)].slice(0, 10),
      );
      void readReceipts();
      useWorkstreamDrafts.setState((s) => ({
        pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
          [w.name]: null,
        }),
      }));
      setLostAttachments(false);
      if (receipt.status === "refused") return false;
      if (receipt.threadId && receipt.environmentId) {
        const ref = scopeThreadRef(receipt.environmentId, receipt.threadId);
        useWorkstreamDrafts.setState({ highlight: { key: threadKey(ref), sendId } });
        if (receipt.status === "started") {
          setStartedHere(receipt.sendId);
          setJustStarted((current) => new Set([...current, receipt.threadId!]));
          if (target.type === "new")
            useWorkstreamDrafts.setState((s) => ({
              sendTargets: dictionary<(typeof s.sendTargets)[string]>(s.sendTargets, {
                [w.name]: {
                  type: "thread",
                  threadId: receipt.threadId!,
                  loadedModel: message.modelSelection,
                  loadedRuntimeMode: message.runtimeMode,
                },
              }),
            }));
        }
      }
      return true;
    } finally {
      sendsInFlight.delete(sendId);
    }
  };
  const visibleReceipts = receipts.filter(
    (r) => !(view.dismissedSends[w.name] ?? []).includes(r.sendId),
  );
  const returns = (
    <div className="space-y-2">
      <div className="max-h-72 space-y-2 overflow-auto">
        {lostAttachments ? (
          <p className="text-xs text-muted-foreground">
            <T>
              Attachments could not be recovered after reload. Attach them again before retrying.
            </T>
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            <T>
              Couldn't refresh or send. Your message is still here. Check the machine connection and
              try again.
            </T>
          </p>
        ) : null}
        {pending ? (
          <section className="rounded-lg border bg-card p-3 text-sm">
            <strong>
              <T>Routing…</T>
            </strong>
            <p className="line-clamp-2 whitespace-pre-wrap">{pending.text}</p>
            <div className="flex gap-2">
              {pending.previews.map((src) => (
                <img
                  key={src}
                  src={src}
                  alt={gt`Attached image`}
                  className="size-12 rounded object-cover"
                />
              ))}
            </div>
          </section>
        ) : null}
        {(showMore ? visibleReceipts : visibleReceipts.slice(0, 2)).map((receipt) => (
          <WorkstreamReceiptCard
            key={receipt.sendId}
            receipt={receipt}
            live={receipt === receipts.find((r) => r.threadId === receipt.threadId)}
            autoOpen={receipt.sendId === startedHere}
            dismiss={() =>
              useWorkstreamDrafts.setState((s) => ({
                dismissedSends: dictionary<readonly string[]>(s.dismissedSends, {
                  [w.name]: [...(s.dismissedSends[w.name] ?? []), receipt.sendId].slice(-100),
                }),
              }))
            }
          />
        ))}
        {!showMore && visibleReceipts.length > 2 ? (
          <Button size="sm" variant="ghost" onClick={() => setShowMore(true)}>
            <T>Show more</T>
          </Button>
        ) : null}
      </div>
      {visibleReceipts.length > 1 ? (
        <Button
          size="sm"
          variant="ghost"
          onClick={() =>
            useWorkstreamDrafts.setState((s) => ({
              dismissedSends: dictionary<readonly string[]>(s.dismissedSends, {
                [w.name]: [
                  ...new Set([
                    ...(s.dismissedSends[w.name] ?? []),
                    ...receipts.map((r) => r.sendId),
                  ]),
                ].slice(-100),
              }),
            }))
          }
        >
          <T>Dismiss all</T>
        </Button>
      ) : null}
      {draftReady && access.canOperate ? (
        <WorkstreamThreadOpenContext.Consumer>
          {(beside) => (
            <Select<string>
              value={
                target.type === "thread" && machine
                  ? threadKey(scopeThreadRef(machine, target.threadId))
                  : target.type
              }
              onValueChange={(value) => {
                if (!value) return;
                const member = w.threads.find((t) => threadKey(t) === value);
                if (member && (member.environmentId !== machine || member.waiting)) {
                  (beside ?? open)(scopeThreadRef(member.environmentId, member.threadId));
                  return;
                }
                const shell = member
                  ? data.shells.find((s) => s.environmentId === machine && s.id === member.threadId)
                  : null;
                const next = member
                  ? {
                      type: "thread" as const,
                      threadId: member.threadId,
                      ...(shell?.modelSelection ? { loadedModel: shell.modelSelection } : {}),
                      ...(shell ? { loadedRuntimeMode: shell.runtimeMode } : {}),
                    }
                  : value === "new"
                    ? { type: "new" as const }
                    : { type: "auto" as const };
                useWorkstreamDrafts.setState((s) => ({
                  sendTargets: dictionary<(typeof s.sendTargets)[string]>(s.sendTargets, {
                    [w.name]: next,
                  }),
                }));
                if (draftId && shell)
                  useComposerDraftStore.getState().setRuntimeMode(draftId, shell.runtimeMode);
                if (draftId && shell?.modelSelection)
                  useComposerDraftStore
                    .getState()
                    .setModelSelection(draftId, shell.modelSelection, {
                      explicit: true,
                      replaceOptions: true,
                    });
              }}
            >
              <SelectTrigger size="xs" variant="ghost" aria-label={gt`Send to`}>
                <SelectValue>
                  {target.type === "thread"
                    ? gt`Send to: ${{ title: w.threads.find((t) => t.threadId === target.threadId)?.title ?? gt`Thread` }}`
                    : target.type === "new"
                      ? gt`Send to: New thread`
                      : gt`Send to: Auto`}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="auto">
                  <T>Auto · picks a thread for you</T>
                </SelectItem>
                {w.threads
                  .filter((t) => !t.settledAt && !t.snoozed)
                  .map((t) => (
                    <SelectItem key={threadKey(t)} value={threadKey(t)}>
                      {t.title} ·{" "}
                      {t.environmentId !== machine ? (
                        gt`On ${{ machine: data.environments.presentationById.get(t.environmentId)?.entry.target.label ?? "Mac" }} · Open`
                      ) : t.waiting ? (
                        gt`Answer · Open`
                      ) : t.working ? (
                        gt`Working`
                      ) : t.failed ? (
                        gt`Failed`
                      ) : t.reply ? (
                        data.now - Date.parse(t.updatedAt) < 60_000 ? (
                          gt`Replied just now`
                        ) : (
                          <ReplyAge time={t.updatedAt} />
                        )
                      ) : (
                        gt`Idle`
                      )}
                    </SelectItem>
                  ))}
                <SelectItem value="new">
                  <T>New thread · new worktree</T>
                </SelectItem>
              </SelectPopup>
            </Select>
          )}
        </WorkstreamThreadOpenContext.Consumer>
      ) : null}
    </div>
  );
  const openFullThread = (ref: ScopedThreadRef) => {
    if (
      data.environments.presentationById.get(ref.environmentId)?.connection.phase === "connected" ||
      !machine
    )
      void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
    else
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams({ ...ref, viaEnvironmentId: machine }),
      });
  };
  const openFull = () => {
    if (lead) openFullThread(lead);
  };
  const chat =
    draftReady && access.canOperate && draft && machine && draftId ? (
      <WorkstreamFullThreadContext value={openFull}>
        <div data-side-chat-pane className="flex min-h-0 flex-1 flex-col">
          <BackgroundThreadContext value>
            <ComposerHandleContext value={null}>
              <ChatView
                environmentId={machine}
                threadId={draft.threadId}
                draftId={draftId}
                routeKind="draft"
                embedded={{
                  hostRef: scopeThreadRef(machine, draft.threadId),
                  openToolDiff: openFull,
                  runShellCommand: openFull,
                }}
                composerTop={returns}
                redirectSend={redirectSend}
                redirectSendPreview={(message) => {
                  if (!message) return setPending(null);
                  const identity = workstreamSendIdentity(
                    {
                      pending: useWorkstreamDrafts.getState().pendingSends[w.name],
                      target,
                      text: message.text,
                      attachments: message.composerAttachments,
                    },
                    newMessageId,
                  );
                  useWorkstreamDrafts.setState((s) => ({
                    pendingSends: dictionary<PendingWorkstreamSend | null>(s.pendingSends, {
                      [w.name]: identity,
                    }),
                  }));
                  sendsInFlight.add(identity.sendId);
                  setPending({ sendId: identity.sendId, ...message });
                }}
              />
            </ComposerHandleContext>
          </BackgroundThreadContext>
        </div>
      </WorkstreamFullThreadContext>
    ) : (
      <div className="p-4 text-sm text-muted-foreground">
        <p>
          {!machine
            ? gt`No machine is available.`
            : (access.reason ??
              (projectFailed ? gt`Couldn't open the composer project.` : gt`Preparing composer…`))}
        </p>
        {returns}
      </div>
    );
  return (
    <WorkstreamChatLayout
      chat={chat}
      overview={overview}
      openLead={lead ? openFull : undefined}
      tabs={tabs.map((t) => ({
        ...t,
        title: data.threads.find((m) => threadKey(m) === threadKey(t))?.title ?? gt`Thread`,
      }))}
      selected={selected}
      open={open}
      select={select}
      close={(key) => {
        setTabs(tabs.filter((t) => threadKey(t) !== key));
        if (selected === key) select("overview");
      }}
      renderThread={(ref) => (
        <WorkstreamFullThreadContext value={() => openFullThread(ref)}>
          <div className="flex justify-end border-b p-1">
            <Button size="sm" variant="ghost" onClick={() => openFullThread(ref)}>
              <T>Open thread</T>
            </Button>
          </div>
          <WorkflowThreadPane
            key={threadKey(ref)}
            viaEnvironmentId={machine ?? ref.environmentId}
            threadRef={ref}
          />
        </WorkstreamFullThreadContext>
      )}
    />
  );
}
