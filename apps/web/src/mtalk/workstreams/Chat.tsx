import { useAtomValue } from "@effect/atom-react";
import { liveShellEnvironmentIdsAtom } from "../../state/shell";
import { useComposerDraftStore } from "../../composerDraftStore";
import { pruneWorkstreamTabs } from "./chatState.logic";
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
  const [sendVersion, setSendVersion] = useState(0);
  const ids = useConnectedEnvironmentIds();
  const permitted = useEnvironmentsWithScope(
    ids.map((environmentId) => ({ environmentId })),
    AuthOrchestrationOperateScope,
  );
  const machine =
    lead?.environmentId ??
    data.organizer ??
    [...ids].sort().find((id) => permitted.has(id) && data.machineStatuses.has(id)) ??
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
  const [startedHere, setStartedHere] = useState<string | null>(null);
  const scratch = useScratchProject();
  const projects = useProjects();
  const snapshot = useAtomCommand(commands.snapshot, { reportFailure: false });
  const send = useAtomCommand(commands.send, { reportFailure: false });
  const sends = useAtomCommand(commands.sends, { reportFailure: false });
  const digest = useAtomCommand(commands.digest, { reportFailure: false });
  const [answer, setAnswer] = useState("");
  const leadDone = lead
    ? data.shells.find((s) => s.environmentId === lead.environmentId && s.id === lead.threadId)
        ?.latestRun?.completedAt
    : null;
  const readAnswer = useStableCallback(async () => {
    if (!lead) return;
    const result = await digest({
      environmentId: lead.environmentId,
      input: { threadIds: [lead.threadId] },
    });
    if (result._tag === "Success") setAnswer(result.value[0]?.lastAssistant ?? "");
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- read the workstream chat's finished answer from its machine when its run completes
  useEffect(() => {
    if (leadDone) void readAnswer();
  }, [leadDone, readAnswer]);
  const retry = useRef<{ key: string; sendId: string } | null>(null);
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
  const draftReady =
    draft?.environmentId === machine && (!mainProjectId || draft?.projectId === mainProjectId);
  const initializeDraft = useStableCallback(async () => {
    if (!machine || !access.canOperate || draftReady) return;
    const project =
      projects.find((p) => p.environmentId === machine && p.id === mainProjectId) ??
      (await scratch.openScratchProject(machine));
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
  const target =
    savedTarget.type === "thread" && !eligible.some((t) => t.threadId === savedTarget.threadId)
      ? { type: "auto" as const }
      : savedTarget;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- authoritative member state invalidates a persisted delivery target
  useEffect(() => {
    if (savedTarget.type === "thread" && target.type === "auto")
      useWorkstreamDrafts.setState((s) => ({
        sendTargets: dictionary<WorkstreamSendTarget>(s.sendTargets, { [w.name]: target }),
      }));
  }, [savedTarget, target, w.name]);
  const readReceipts = useStableCallback(async () => {
    if (!machine) return;
    const result = await sends({ environmentId: machine, input: { name: w.name } });
    if (result._tag === "Success")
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
  });
  const activity = w.threads
    .map((t) => `${threadKey(t)}:${t.updatedAt}:${t.messageCount}`)
    .join("|");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh durable receipts when server member activity changes, with no polling
  useEffect(() => {
    void readReceipts();
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- member activity, identity and machine changes invalidate the server receipts read by this stable callback
  }, [machine, w.name, activity, readReceipts]);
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
    const key = JSON.stringify({
      text: message.text,
      attachments: message.attachments,
      context: message.context,
      modelSelection: message.modelSelection,
      target,
    });
    const sendId = retry.current?.key === key ? retry.current.sendId : newMessageId();
    retry.current = { key, sendId };
    setPending({ sendId, text: message.text, previews: message.previews });
    setSendVersion((v) => v + 1);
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
        target,
        message: {
          text: message.text,
          attachments: message.attachments,
          ...(message.context ? { context: message.context } : {}),
        },
        modelSelection: message.modelSelection,
        projectId: mainProjectId ?? draft.projectId,
        ...(fallback ? { scratchProjectId: fallback.id } : {}),
      },
    });
    setPending(null);
    setError(result._tag !== "Success");
    if (result._tag !== "Success") return false;
    const receipt = result.value;
    setReceipts((current) => [receipt, ...current.filter((r) => r.sendId !== sendId)].slice(0, 10));
    void readReceipts();
    if (receipt.status === "refused") {
      retry.current = null;
      return false;
    }
    retry.current = null;
    if (receipt.threadId && receipt.environmentId) {
      const ref = scopeThreadRef(receipt.environmentId, receipt.threadId);
      useWorkstreamDrafts.setState({ highlight: { key: threadKey(ref), sendId } });
      if (receipt.status === "started") setStartedHere(receipt.sendId);
    }
    return true;
  };
  const visibleReceipts = receipts.filter(
    (r) => !(view.dismissedSends[w.name] ?? []).includes(r.sendId),
  );
  const returns = (
    <div className="space-y-2">
      <div className="max-h-72 space-y-2 overflow-auto">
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
            <p className="whitespace-pre-wrap">{pending.text}</p>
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
        {(showMore ? visibleReceipts : visibleReceipts.slice(0, 3)).map((receipt) => (
          <WorkstreamReceiptCard
            key={receipt.sendId}
            receipt={receipt}
            answer={receipt === visibleReceipts.find((r) => r.status === "answered") ? answer : ""}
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
        {!showMore && visibleReceipts.length > 3 ? (
          <Button size="sm" variant="ghost" onClick={() => setShowMore(true)}>
            <T>Show more</T>
          </Button>
        ) : null}
      </div>
      <WorkstreamThreadOpenContext.Consumer>
        {(beside) => (
          <Select<string>
            value={target.type === "thread" ? target.threadId : target.type}
            onValueChange={(value) => {
              if (!value) return;
              const member = w.threads.find((t) => t.threadId === value);
              if (member && (member.environmentId !== machine || member.waiting)) {
                (beside ?? open)(scopeThreadRef(member.environmentId, member.threadId));
                return;
              }
              const next = member
                ? { type: "thread" as const, threadId: member.threadId }
                : value === "new"
                  ? { type: "new" as const }
                  : { type: "auto" as const };
              useWorkstreamDrafts.setState((s) => ({
                sendTargets: dictionary(s.sendTargets, { [w.name]: next }),
              }));
              const shell = member
                ? data.shells.find((s) => s.environmentId === machine && s.id === member.threadId)
                : null;
              if (draftId && shell?.modelSelection)
                useComposerDraftStore.getState().setModelSelection(draftId, shell.modelSelection, {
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
                  <SelectItem key={threadKey(t)} value={t.threadId}>
                    {t.title} ·{" "}
                    {t.environmentId !== machine
                      ? gt`On ${{ machine: data.environments.presentationById.get(t.environmentId)?.entry.target.label ?? "Mac" }} · Open`
                      : t.waiting
                        ? gt`Answer · Open`
                        : t.working
                          ? gt`Working`
                          : t.failed
                            ? gt`Failed`
                            : t.reply
                              ? data.now - Date.parse(t.updatedAt) < 60_000
                                ? gt`Replied just now`
                                : gt`Replied ${{ minutes: Math.floor((data.now - Date.parse(t.updatedAt)) / 60000) }}m ago`
                              : gt`Idle`}
                  </SelectItem>
                ))}
              <SelectItem value="new">
                {w.threads.find((t) => t.environmentId === machine && t.defaultBranch)
                  ?.defaultBranch
                  ? gt`New thread · new worktree from ${{ branch: w.threads.find((t) => t.environmentId === machine && t.defaultBranch)!.defaultBranch }}`
                  : gt`New thread · new worktree`}
              </SelectItem>
            </SelectPopup>
          </Select>
        )}
      </WorkstreamThreadOpenContext.Consumer>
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
    draft && machine && draftId ? (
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
                redirectSendPreview={(message) =>
                  setPending(message ? { sendId: "", ...message } : null)
                }
              />
            </ComposerHandleContext>
          </BackgroundThreadContext>
        </div>
      </WorkstreamFullThreadContext>
    ) : (
      <div className="p-4 text-sm text-muted-foreground">
        <T>Preparing composer…</T>
      </div>
    );
  return (
    <WorkstreamChatLayout
      chat={chat}
      overview={overview}
      sendVersion={sendVersion}
      openLead={lead ? openFull : undefined}
      openHistory={lead ? openFull : undefined}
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
